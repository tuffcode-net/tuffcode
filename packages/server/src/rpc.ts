import {
  AdapterEventSchema,
  methods,
  ProviderKindSchema,
  type AdapterEvent,
  type ClientRequest,
  type EventRow,
  type ProviderKind,
  type RemoteTunnelStatus,
  type RpcMethod,
  type RpcParams,
  type PermissionMode,
  type RpcResult,
  type ServerResponse,
  type Thread,
  type ThreadEventRow,
} from '@tuffcode/contracts';
import { cacheRoot } from '@tuffcode/shared';
import type { z } from 'zod';
import { buildBrainGraph } from './brain/graph.js';
import { createBrainRpcHandlers, type BrainHandlerDeps } from './brain/handlers.js';
import { searchMemory } from './brain/search.js';
import { createBrainStore } from './brain/store.js';
import { createBrowserRpcHandlers } from './browser/rpc.js';
import type { Browser } from './browser/bridge.js';
import { createCommentHandlers } from './comments/rpc.js';
import {
  cacheRates,
  cacheSavings,
  estimateCost,
  type CacheRates,
  type CostSource,
} from './context/pricing.js';
import { createContextHandlers } from './context/rpc.js';
import { createCouncilHandlers } from './council/rpc.js';
import type { Council } from './council/types.js';
import { dashboardThreads } from './dashboard.js';
import type { Repos } from './db/repos/index.js';
import type { DiagnosticsInput } from './diagnostics.js';
import { createDiagnosticsHandlers } from './diagnostics.js';
import { badRequest, RpcError } from './errors.js';
import type { EventBus } from './events.js';
import {
  assertGitHubCli,
  commitThread,
  createCheckpoint,
  getDiff,
  listCheckpoints,
  openPullRequest,
  preparePullRequest,
  pushThread,
  requireWorktree,
  revertCheckpoint,
} from './git/index.js';
import { applyHunks, readThreadHunks } from './git/hunks.js';
import { parsePullRequestNumber, readChecks } from './git/checks.js';
import { networkInterfaces } from 'node:os';
import { discoverInterfaces } from './interfaces.js';
import { registerMcpRpc } from './mcp/rpc.js';
import type { McpService } from './mcp/service.js';
import { createPeerHandlers } from './peers/rpc.js';
import type { PeersService } from './peers/service.js';
import { addProject, addRemoteProject, listProjects, refreshProject, removeProject } from './projects.js';
import { createPromptHandlers } from './prompt/rpc.js';
import { readCachedMetaIndex } from './providers/models-dev.js';
import { createProviderHandlers } from './providers/rpc.js';
import type { ProvidersService } from './providers/service.js';
import { createRunnerHandlers } from './runner/rpc.js';
import type { Runner } from './runner/runner.js';
import {
  isRemoteMethodAllowed,
  remoteRequestViolation,
  type RemotePrincipal,
} from './remote-policy.js';
import { createSubagentHandlers } from './subagents/rpc.js';
import { createSearchHandlers } from './tools/search/rpc.js';
import type { SearchHolder } from './tools/search/holder.js';
import type { Subagents } from './subagents/types.js';
import {
  createThread,
  deleteThread,
  getThread,
  listThreads,
  searchThreads,
  updateThread,
} from './threads.js';

export interface RpcDeps {
  repos: Repos;
  bus: EventBus;
  version: string;
  startedAt: number;
  dbPath: string;
  runner: Runner;
  providers: ProvidersService;
  brain: BrainHandlerDeps;
  commands: RpcHandlers;
  diagnostics: DiagnosticsInput;
  /** Present once the council slice is wired; absent leaves its methods unregistered. */
  council?: Council;
  /** Present once the subagent slice is wired; absent leaves its methods unregistered. */
  subagents?: Subagents;
  /** Present once the MCP slice is wired; absent leaves its methods unregistered. */
  mcp?: McpService;
  /** Present once the peer slice is wired; absent leaves its methods unregistered. */
  peers?: PeersService;
  /** The configured search key; present once the search slice is wired. */
  search?: SearchHolder;
  featureHandlers: readonly RpcHandlers[];
  /** Present when the desktop bridge exists; absent leaves the browser methods closed. */
  browser?: Browser;
  /** Present once the tunnel slice is wired; absent leaves `remote.tunnel` unregistered. */
  tunnel?: { status(): RemoteTunnelStatus };
}

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;
export type RpcHandlers = ReadonlyMap<string, RpcHandler>;

type HandlerFor<M extends RpcMethod> = (
  params: RpcParams<M>,
) => RpcResult<M> | Promise<RpcResult<M>>;

interface MethodDefinition {
  readonly params: z.ZodType;
  readonly result: z.ZodType;
}

const definitions: Record<string, MethodDefinition> = methods;

/** The rates a turn with no cache data carries: null, never a fabricated zero. */
const NO_CACHE_RATES: CacheRates = { hitRate: null, writeRate: null };

/** The provider kind behind a usage row, or null when the id resolves to no kind. */
function parseProviderKind(id: string): ProviderKind | null {
  const parsed = ProviderKindSchema.safeParse(id);
  return parsed.success ? parsed.data : null;
}

function parseAdapterEvent(row: EventRow): AdapterEvent {
  const parsed = AdapterEventSchema.safeParse(row.payload);
  if (!parsed.success) throw new RpcError('internal', 'stored event payload is invalid');
  return parsed.data;
}

/**
 * The exact method set this slice implements. Later slices add their methods by
 * extending this function; anything not registered is rejected by `dispatch`, never
 * answered by a stub.
 */
export function createRpcHandlers(deps: RpcDeps): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();

  function define<M extends RpcMethod>(method: M, handler: HandlerFor<M>): void {
    // dispatch already parsed params with the contract schema for this method.
    handlers.set(method, (params) => handler(params as RpcParams<M>));
  }

  /** Feature maps merge here; a duplicate is a startup bug, never last-wins. */
  function register(map: RpcHandlers): void {
    for (const [method, handler] of map) {
      if (handlers.has(method)) {
        throw new Error(`duplicate RPC method registration: ${method}`);
      }
      handlers.set(method, handler);
    }
  }

  function emitThread(thread: Thread): void {
    deps.bus.emit({ kind: 'event', type: 'thread.updated', threadId: thread.id, payload: thread });
  }

  define('app.health', () => ({
    version: deps.version,
    pid: process.pid,
    uptimeMs: Date.now() - deps.startedAt,
    dbPath: deps.dbPath,
    // A peer compares this with the id its claim reported, so the two ends agree on
    // which machine the link reaches before any thread is relayed.
    deviceId: deps.repos.remoteSessions.ensureDeviceId(),
    platform: process.platform,
  }));

  define('projects.list', () => listProjects(deps.repos));
  define('projects.add', ({ path, machineId }) =>
    machineId === undefined ? addProject(deps.repos, path) : addRemoteProject(deps.repos, path, machineId),
  );
  define('projects.remove', async ({ id, deleteWorktrees }) => {
    await removeProject(deps.repos, id, deleteWorktrees ?? false);
    return {};
  });
  define('projects.refresh', ({ id }) => refreshProject(deps.repos, id));

  define('threads.list', ({ projectId }) => listThreads(deps.repos, projectId));
  define('threads.dashboard', () => ({ threads: dashboardThreads(deps.repos) }));
  define('threads.create', async (params) => {
    const thread = await createThread(deps.repos, params);
    emitThread(thread);
    return thread;
  });
  define('threads.get', ({ id }) => getThread(deps.repos, id));
  define('threads.update', (params) => {
    const thread = updateThread(deps.repos, params);
    emitThread(thread);
    return thread;
  });
  define('threads.search', ({ query, limit }) => searchThreads(deps.repos, query, limit));
  define('threads.delete', async ({ id, removeWorktree }) => {
    // A deleted parent must not leave a live child: stop every queued or running child
    // first, then remove the child thread rows, which the parent's ON DELETE SET NULL
    // would otherwise turn into top-level conversations with live worktrees.
    await deps.subagents?.cancelAll(id);
    for (const child of deps.repos.subagents.listByThread(id)) {
      if (child.childThreadId !== null) deps.repos.threads.remove(child.childThreadId);
    }
    await deps.runner.disposeThread(id);
    await deleteThread(deps.repos, id, removeWorktree ?? false);
    return {};
  });
  define('threads.events', ({ id, sinceSeq, limit }) => {
    const thread = getThread(deps.repos, id);
    const max = Math.min(limit ?? 200, 1000);
    const rows = deps.repos.events.since(thread.id, sinceSeq ?? 0, max + 1);
    const events: ThreadEventRow[] = rows
      .slice(0, max)
      .map((row) => ({ ...row, payload: parseAdapterEvent(row) }));
    return { events, hasMore: rows.length > max };
  });

  // getThread is the ownership check: an unknown thread is not-found, never an
  // empty list that hides a bad id.
  define('messages.list', ({ threadId }) =>
    deps.repos.messages.list(getThread(deps.repos, threadId).id),
  );

  define('settings.get', () => deps.repos.settings.get());
  define('settings.set', async ({ patch }) => {
    const settings = deps.repos.settings.patch(patch);
    // A provider change rebuilds the search service so the next turn uses it.
    if (patch.searchProvider !== undefined) await deps.search?.refresh();
    deps.bus.emit({ kind: 'event', type: 'settings.updated', payload: settings });
    return settings;
  });
  // Read only: the settings UI offers these addresses instead of free text. A paired
  // device never calls it, so it stays out of REMOTE_ALLOWED_METHODS.
  define('remote.interfaces', () => ({ candidates: discoverInterfaces(networkInterfaces()) }));
  // Read only: the single source for the renderer's tunnel setup line and errors. Not
  // added to REMOTE_ALLOWED_METHODS, so a paired phone cannot call it (default deny).
  const tunnelStatus = deps.tunnel;
  if (tunnelStatus !== undefined) define('remote.tunnel', () => tunnelStatus.status());

  define('checkpoints.create', ({ threadId, label }) => {
    // The live turn is the one the checkpoint belongs to; between turns it stays null.
    const turnId = deps.runner.listActive().find((run) => run.threadId === threadId)?.turnId;
    return createCheckpoint(deps.repos, threadId, label, turnId);
  });
  define('checkpoints.list', ({ threadId }) => listCheckpoints(deps.repos, threadId));
  define('checkpoints.revert', async ({ threadId, checkpointId, confirm }) => {
    // The contract already pins confirm to true; passing it through keeps the
    // destructive git calls behind the domain-level gate instead of a literal.
    await revertCheckpoint(deps.repos, threadId, checkpointId, confirm);
    return {};
  });

  define('diff.get', async ({ threadId, checkpointId }) => ({
    files: await getDiff(deps.repos, threadId, checkpointId),
  }));
  define('diff.hunks', async ({ threadId }) => ({
    files: await readThreadHunks(deps.repos, threadId),
  }));
  define('diff.applyHunks', (params) => applyHunks(deps.repos, params));

  define('usage.get', async ({ threadId }) => {
    // getThread is the ownership check: an unknown thread is not-found.
    getThread(deps.repos, threadId);
    const index = await readCachedMetaIndex(cacheRoot());
    let savingsUsd: number | null = null;
    let totalCostUsd = 0;
    let totalHasCost = false;
    let totalExcludesCache = false;
    let totalReportsCache = false;
    const turns = deps.repos.turnUsage.listByThread(threadId).map((turn, turnIndex) => {
      const counts = {
        inputTokens: turn.inputTokens,
        cachedInputTokens: turn.cachedInputTokens,
        cacheWriteInputTokens: turn.cacheWriteInputTokens,
        outputTokens: turn.outputTokens,
        reasoningOutputTokens: turn.reasoningOutputTokens,
      };
      // `turn.providerId` is `thread.providerId`; a built-in provider carries its kind
      // as the id, so the registry resolves a custom record id and the raw id parse
      // covers the built-ins. An unresolved id keeps the stored cost and reads the
      // input as the inclusive shape, the default the pricing code applies.
      const kind = parseProviderKind(
        deps.repos.providers.get(turn.providerId)?.kind ?? turn.providerId,
      );
      const excludesCache = kind === 'claude' || kind === 'anthropic';
      // The total's frame comes from the first turn: rows persist thread.providerId, so
      // a thread keeps one provider and the frame matches every row in practice.
      if (turnIndex === 0) totalExcludesCache = excludesCache;
      // A provider that reports one lump token count (acp, opencode) has no cache data
      // at all, so its rates are null rather than a fabricated zero. The reporters
      // (claude, codex) can genuinely read zero.
      const reportsCache =
        kind === 'claude' ||
        kind === 'anthropic' ||
        kind === 'codex' ||
        kind === 'openai-compatible';
      if (turnIndex === 0) totalReportsCache = reportsCache;
      const rates = reportsCache ? cacheRates(counts, excludesCache) : NO_CACHE_RATES;
      // The estimate is read-time only: nothing is written back, so the stored
      // reported/unknown provenance stays and a price update retroactively improves
      // old rows. An unresolved kind or an unknown price keeps the stored cost.
      let costUsd = turn.costUsd;
      let costSource: CostSource = turn.costSource;
      if (costUsd === null && index !== null && kind !== null) {
        const estimate = estimateCost(index, turn.modelId, counts, kind);
        if (estimate.usd !== null) {
          costUsd = estimate.usd;
          costSource = 'estimated';
        }
      }
      if (costUsd !== null) {
        totalCostUsd += costUsd;
        totalHasCost = true;
      }
      // A reported total already includes the cache discount, so it must not also
      // receive a computed saving. Without a cached price the saving is unknown.
      const saving =
        turn.costSource === 'reported' || index === null
          ? null
          : cacheSavings(index, turn.modelId, counts).usd;
      if (saving !== null) savingsUsd = (savingsUsd ?? 0) + saving;
      return {
        ...turn,
        costUsd,
        costSource,
        cacheHitRate: rates.hitRate,
        cacheWriteRate: rates.writeRate,
        cacheSavingsUsd: saving,
      };
    });
    const stored = deps.repos.turnUsage.totalByThread(threadId);
    const totalRates = totalReportsCache
      ? cacheRates(
          {
            inputTokens: stored.inputTokens,
            cachedInputTokens: stored.cachedInputTokens,
            cacheWriteInputTokens: stored.cacheWriteInputTokens,
            outputTokens: stored.outputTokens,
            reasoningOutputTokens: stored.reasoningOutputTokens,
          },
          totalExcludesCache,
        )
      : NO_CACHE_RATES;
    return {
      turns,
      total: {
        ...stored,
        // The response total re-sums the mapped rows so mixed reported and estimated
        // costs add up; an all-unknown thread keeps a null total cost.
        costUsd: totalHasCost ? totalCostUsd : null,
        cacheHitRate: totalRates.hitRate,
        cacheWriteRate: totalRates.writeRate,
        cacheSavingsUsd: savingsUsd,
      },
      today: deps.repos.turnUsage.todayTotals(),
    };
  });

  define('git.commit', ({ threadId, message }) => commitThread(deps.repos, threadId, message));
  define('git.push', ({ threadId }) => pushThread(deps.repos, threadId));
  define('git.pr', async ({ threadId, title, body, draft }) => {
    // gh is checked before preparePullRequest, so a missing or signed-out CLI fails
    // without first committing and pushing work the user did not expect to leave.
    await assertGitHubCli(deps.repos, threadId);
    await preparePullRequest(deps.repos, threadId, title);
    const result = await openPullRequest(deps.repos, threadId, { title, body, draft });
    deps.repos.threads.setPrUrl(threadId, result.url);
    emitThread(getThread(deps.repos, threadId));
    return result;
  });
  define('git.checks', async ({ threadId }) => {
    const { thread, worktreePath } = requireWorktree(deps.repos, threadId);
    const prNumber = parsePullRequestNumber(thread.prUrl);
    if (prNumber === null) throw badRequest('thread has no pull request');
    return readChecks(worktreePath, prNumber);
  });

  register(createRunnerHandlers({ runner: deps.runner }));
  register(createPromptHandlers({ repos: deps.repos, runner: deps.runner }));
  register(createContextHandlers({ repos: deps.repos, runner: deps.runner }));
  register(createProviderHandlers({ providers: deps.providers }));
  if (deps.search !== undefined) register(createSearchHandlers({ search: deps.search }));
  register(createCommentHandlers({ repos: deps.repos }));
  register(createBrainRpcHandlers(deps.brain));
  define('brain.graph', (params) => buildBrainGraph(deps.repos.brain, params));
  define('memory.search', (params) => searchMemory(createBrainStore(deps.repos.brain), params));
  register(deps.commands);
  register(createDiagnosticsHandlers(deps.diagnostics));
  if (deps.browser !== undefined) {
    register(createBrowserRpcHandlers({ browser: deps.browser, bus: deps.bus }));
  }
  if (deps.council !== undefined) register(createCouncilHandlers({ council: deps.council }));
  if (deps.subagents !== undefined) {
    register(createSubagentHandlers({ subagents: deps.subagents }));
  }
  if (deps.mcp !== undefined) registerMcpRpc(register, deps.mcp);
  if (deps.peers !== undefined) register(createPeerHandlers(deps.peers));
  for (const feature of deps.featureHandlers) register(feature);

  return handlers;
}

/** Maps a thrown value to a contract error without ever exposing a stack trace. */
export function errorResponse(id: string, error: unknown): ServerResponse {
  if (error instanceof RpcError) {
    return {
      id,
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return { id, ok: false, error: { code: 'internal', message: 'internal error' } };
}

export interface DispatchContext {
  /** Who opened the socket. A paired phone is `remote` and is allowlisted. */
  readonly principal: RemotePrincipal;
  /** The desktop default, so a remote thread cannot start wider than it. */
  readonly defaultPermissionMode: PermissionMode;
}

const DESKTOP_CONTEXT: DispatchContext = {
  principal: 'desktop',
  defaultPermissionMode: 'full-auto',
};

/**
 * Validates params, runs the handler, validates the result. Unknown methods and bad
 * params are `bad-request`; a handler that returns something off-contract is
 * `internal`, which surfaces a server bug instead of shipping malformed data.
 *
 * A remote principal is checked against the allowlist before anything else runs, and
 * against the per method parameter guards after the params parse.
 */
export async function dispatch(
  handlers: RpcHandlers,
  request: ClientRequest,
  context: DispatchContext = DESKTOP_CONTEXT,
): Promise<ServerResponse> {
  if (context.principal === 'remote' && !isRemoteMethodAllowed(request.method)) {
    return {
      id: request.id,
      ok: false,
      error: {
        code: 'permission-denied',
        message: `a paired device cannot call ${request.method}`,
      },
    };
  }
  const handler = handlers.get(request.method);
  const definition = definitions[request.method];
  if (handler === undefined || definition === undefined) {
    return {
      id: request.id,
      ok: false,
      error: { code: 'bad-request', message: `unknown method: ${request.method}` },
    };
  }
  const params = definition.params.safeParse(request.params);
  if (!params.success) {
    return {
      id: request.id,
      ok: false,
      error: {
        code: 'bad-request',
        message: 'invalid params',
        details: params.error.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      },
    };
  }
  if (context.principal === 'remote') {
    const violation = remoteRequestViolation(request.method, params.data, {
      defaultPermissionMode: context.defaultPermissionMode,
    });
    if (violation !== undefined) {
      return { id: request.id, ok: false, error: violation };
    }
  }
  try {
    const result = await handler(params.data);
    const parsed = definition.result.safeParse(result);
    if (!parsed.success) {
      return {
        id: request.id,
        ok: false,
        error: { code: 'internal', message: 'handler returned an invalid result' },
      };
    }
    return { id: request.id, ok: true, result: parsed.data };
  } catch (error) {
    return errorResponse(request.id, error);
  }
}
