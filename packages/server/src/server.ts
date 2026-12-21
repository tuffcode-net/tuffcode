import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_REMOTE_SETTINGS,
  browserRefRegistry,
  remoteListenerChanged,
  type RemoteSettings,
  type ServerEvent,
  type Settings,
} from '@tuffcode/contracts';
import {
  cacheRoot,
  createLogger,
  dbPath as defaultDbPath,
  logsDir,
  pluginsRoot,
  serverJsonPath,
  type Logger,
} from '@tuffcode/shared';
import {
  createAdapterDeps,
  createAdapterForProvider,
  type AdapterFactoryOverrides,
} from './adapters/factory.js';
import { createResolveCommand } from './adapters/resolveCommand.js';
import {
  createSessionAuth,
  createPairingStore,
  ensureToken,
  hashSecret,
  verifyToken,
} from './auth.js';
import { searchMemory } from './brain/search.js';
import { createBrainStore } from './brain/store.js';
import { createBrowserBridge, type Browser } from './browser/bridge.js';
import { decideBrowserOrigin } from './browser/policy.js';
import { createRunningBudget } from './budget.js';
import { createCommandHandlers } from './commands/handlers.js';
import { recoverOrphanedGoals } from './council/recover.js';
import { createCouncil } from './council/service.js';
import { closeDb, migrate, openDb } from './db/index.js';
import { createRepos, type Repos } from './db/repos/index.js';
import { createWarningLog, type DiagnosticsInput } from './diagnostics.js';
import { createEventBus, type EventBus } from './events.js';
import { createHttpServer as createHttpSurface } from './http.js';
import { discoverInterfaces } from './interfaces.js';
import { createDiagnosticsTool } from './lsp/diagnostics-tool.js';
import { createLspManager } from './lsp/manager.js';
import { createPostEditDiagnostics } from './lsp/post-edit.js';
import { createMcpService, type McpService } from './mcp/service.js';
import { createPeersService } from './peers/service.js';
import { createProvidersService, type ProvidersService } from './providers/service.js';
import { createTerminalHandlers } from './pty/handlers.js';
import { TerminalService } from './pty/service.js';
import { createRpcHandlers, type RpcHandlers } from './rpc.js';
import { createRemoteTunnel, type TunnelClientFactory } from './remote-tunnel.js';
import { createRunner, type Runner } from './runner/runner.js';
import { SECRETS_BACKEND_ENV_VAR, envSecretsSelected } from '@tuffcode/contracts';
import { createSecretBridge, type SecretPort, type Secrets } from './secrets/bridge.js';
import { createSkillHandlers } from './skills/handlers.js';
import { createSubagents } from './subagents/service.js';
import { backfillTitles } from './titles.js';
import { createFileHandlers } from './files/service.js';
import { loadSkill } from './skills/discover.js';
import { pluginSkillRoots } from './skills/roots.js';
import { createPluginHandlers } from './plugins/rpc.js';
import { createPluginsService } from './plugins/service.js';
import { createTodoHandlers } from './todos/rpc.js';
import { createTodoService } from './todos/service.js';
import { createWebFetch } from './tools/web-fetch.js';
import { createSearchHolder } from './tools/search/holder.js';
import { createWebSearchTool } from './tools/search/tool.js';
import type { Subagents } from './subagents/types.js';
import { createExtraTools } from './tools/extra.js';
import { createSshPool } from './ssh/pool.js';
import { createMachineHandlers } from './ssh/rpc.js';
import { requireLocalThread } from './remote-thread.js';
import { createRemoteSockets } from './remote-sockets.js';
import { attachWebSocket, type AttachedWebSocket } from './ws.js';

/** How many recent warnings a renderer that connects late is replayed. */
const RECENT_WARNING_LIMIT = 20;

/** Warning codes a listener that is up, or turned off, has resolved. */
const RESOLVED_REMOTE_WARNING_CODES: Readonly<Record<string, true>> = {
  'remote-bind-failed': true,
  'remote-reconfigure-failed': true,
  'remote-firewall-hint': true,
};

/**
 * Drops warnings a live listener makes false. They are never persisted, but the ring is
 * replayed to every new socket, so a resolved failure would otherwise come back after a
 * reload and tell the user remote is down while it is up.
 */
export function pruneResolvedRemoteWarnings(events: ServerEvent[]): void {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'server.warning') continue;
    const code = event.payload.code;
    if (code !== undefined && RESOLVED_REMOTE_WARNING_CODES[code] === true) events.splice(index, 1);
  }
}

/** Node attaches the errno to syscall errors; fall back to the error name. */
function errorCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return error instanceof Error ? error.name : 'UNKNOWN';
}

function hasBinary(name: string): boolean {
  const path = process.env.PATH ?? '';
  return path
    .split(':')
    .some((directory) => directory.length > 0 && existsSync(resolve(directory, name)));
}

/** The firewall tool this host actually has, or a generic instruction when neither is found. */
function firewallAllowHint(port: number): string {
  if (hasBinary('ufw')) return `open TCP ${port} with sudo ufw allow ${port}/tcp`;
  if (hasBinary('firewall-cmd')) {
    return `open TCP ${port} with sudo firewall-cmd --add-port=${port}/tcp --permanent && sudo firewall-cmd --reload`;
  }
  return `allow TCP ${port} inbound in your firewall (ufw or firewalld)`;
}

/** Hostname of an http(s) public URL, or undefined when it is unset or unusable. */
function publicHostname(publicUrl: string): string | undefined {
  const raw = publicUrl.trim();
  if (raw.length === 0) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return undefined;
  }
}

/**
 * True when the public host names this machine. A mismatch on Linux usually means the
 * traffic arrives through NAT or a proxy, so a closed firewall port is the likely reason
 * a phone cannot connect.
 */
function publicHostIsLocal(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.')) return true;
  return discoverInterfaces(networkInterfaces()).some(
    (candidate) =>
      candidate.address.toLowerCase() === hostname || candidate.name.toLowerCase() === hostname,
  );
}

export interface ServerJson {
  port: number;
  token: string;
  pid: number;
  startedAt: number;
  /** The remote listener's port while remote access is on, otherwise null. */
  remotePort: number | null;
}

export interface StartServerOptions {
  version?: string;
  dbFile?: string;
  port?: number;
  writeServerJson?: boolean;
  /** Electron's utilityProcess message port for the safeStorage and browser bridges. */
  parentPort?: SecretPort;
  /** Handler maps owned by other slices, merged into the registry. */
  featureHandlers?: readonly RpcHandlers[];
  adapterOverrides?: AdapterFactoryOverrides;
  logger?: Logger;
  /** Overrides for the persisted remote settings, used by tests and the packaged app. */
  remoteOverrides?: Partial<RemoteSettings>;
  /** Test seam for the tunnel SDK client; defaults to the real lazy factory. */
  tunnelClientFactory?: TunnelClientFactory;
  /** Built renderer directory; defaults to `TUFFCODE_WEB_ROOT` or `apps/web/dist`. */
  webRoot?: string;
}

export interface RunningServer {
  port: number;
  host: string;
  token: string;
  dbPath: string;
  db: DatabaseSync;
  repos: Repos;
  bus: EventBus;
  handlers: RpcHandlers;
  httpServer: Server;
  runner: Runner;
  providers: ProvidersService;
  secrets: Secrets;
  browser: Browser;
  mcp: McpService;
  /** Effective remote access settings right now; replaced when the user saves. */
  readonly remote: RemoteSettings;
  /** The remote listener's port while remote access is on, otherwise undefined. */
  readonly remotePort: number | undefined;
  webRoot: string | undefined;
  close(): Promise<void>;
}

function listen(server: Server, host: string, port: number): Promise<void> {
  const { promise, resolve: resolveListen, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(port, host, () => {
    server.off('error', reject);
    resolveListen();
  });
  return promise;
}

/** Where the built renderer lives: explicit option, Electron's env var, then the workspace path. */
function resolveWebRoot(explicit: string | undefined): string | undefined {
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const fromEnv = process.env['TUFFCODE_WEB_ROOT'];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  const candidate = resolve(process.cwd(), 'apps', 'web', 'dist');
  return existsSync(candidate) ? candidate : undefined;
}

function closeHttp(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => {
    resolve();
  });
  return promise;
}

/** Writes `~/.tuffcode/server.json` with mode 0600 for the Electron main process. */
export function writeServerJson(info: ServerJson): void {
  const file = serverJsonPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
}

/**
 * Boots the Node-side core: database plus migrations, token, HTTP surface, WS
 * transport, provider registry, secret bridge, thread runner, and the RPC registry.
 * Binds 127.0.0.1 on an OS-assigned port unless remote access is enabled.
 */
export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const version = options.version ?? process.env.TUFFCODE_APP_VERSION ?? '0.0.0';
  const file = options.dbFile ?? defaultDbPath();
  const db = openDb(file);
  migrate(db);
  const repos = createRepos(db);
  // Discovery used to write its fallback shape as if the endpoint had declared it, which
  // made the provider Vision toggle unreachable for those rows. Null them once per boot.
  repos.providers.repairDefaultCapabilities();
  const bus = createEventBus();
  /** One id per server process: a new process failing is a new failure to the renderer. */
  const warningInstance = randomUUID();

  function emitWarning(payload: { message: string; code?: string }): void {
    bus.emit({
      kind: 'event',
      type: 'server.warning',
      payload: { ...payload, instance: warningInstance },
    });
  }
  const token = ensureToken();
  const startedAt = Date.now();
  const storedRemote = repos.settings.get().remote ?? DEFAULT_REMOTE_SETTINGS;
  // Overrides are a test and packaged-app seam for the boot value. A settings save
  // replaces them, which is what lets a test disable remote access at runtime.
  let remote: RemoteSettings = { ...storedRemote, ...options.remoteOverrides };
  const getRemote = (): RemoteSettings => remote;
  const getSettings = (): Settings => repos.settings.get();
  const webRoot = resolveWebRoot(options.webRoot);
  // The fingerprint of the file token decides whether paired devices survive a boot.
  repos.remoteSessions.syncTokenFingerprint(hashSecret(token), new Date().toISOString());
  const pairing = createPairingStore();
  const sessions = createSessionAuth(repos.remoteSessions);

  const logger = options.logger ?? createLogger({ dir: logsDir(), channel: 'server' });
  const adapterLogger = createLogger({ dir: logsDir(), channel: 'adapter' });
  const secrets = createSecretBridge(options.parentPort);
  logger.info('secret storage backend', { backend: secrets.backend });
  if (
    !envSecretsSelected(process.env) &&
    (process.env[SECRETS_BACKEND_ENV_VAR] ?? '').trim().length > 0
  ) {
    logger.warn('ignoring an unknown secrets backend switch', {
      variable: SECRETS_BACKEND_ENV_VAR,
      accepted: 'env',
    });
  }
  // One SSH pool over every configured machine. The secret bundle resolves through the
  // bridge right before each connect; the host key is always verified.
  const sshPool = createSshPool({ machines: repos.sshMachines, secrets, logger });
  const searchHolder = createSearchHolder({
    secrets,
    settings: () => repos.settings.get(),
  });
  // The bridge may answer slowly or never (a headless run has no port); the tool stays
  // absent until the read settles, and the read never rejects.
  void searchHolder.refresh().catch(() => undefined);
  const browser = createBrowserBridge(options.parentPort);
  const resolveCommand = createResolveCommand();
  // Servers stay lazy: nothing spawns until the diagnostics slice asks for a file.
  const lsp = createLspManager({
    resolveCommand,
    logger,
    onSummary: ({ worktree, files }) => {
      const target = resolve(worktree);
      for (const thread of repos.threads.list()) {
        const project = repos.projects.get(thread.projectId);
        const threadRoot = thread.worktreePath ?? project?.path;
        if (threadRoot === undefined || resolve(threadRoot) !== target) continue;
        bus.emit({
          kind: 'event',
          type: 'diagnostics.updated',
          threadId: thread.id,
          payload: { threadId: thread.id, files },
        });
      }
    },
  });
  // Read the setting per edit so turning it off takes effect without a restart.
  const postEditDiagnostics = createPostEditDiagnostics({
    manager: lsp,
    enabled: () => repos.settings.get().lsp.postEdit,
  });
  const warnings = createWarningLog();
  // A renderer can connect long after a boot-time bind failure, so the last warnings are
  // kept in memory and replayed once to each new socket. They are never persisted.
  const recentWarnings: ServerEvent[] = [];
  bus.subscribe((event) => {
    // A proxied frame never drives a local control path.
    if (event.peerId !== undefined) return;
    if (event.type !== 'server.warning') return;
    warnings.push(event.payload.message);
    recentWarnings.push(event);
    if (recentWarnings.length > RECENT_WARNING_LIMIT) {
      recentWarnings.splice(0, recentWarnings.length - RECENT_WARNING_LIMIT);
    }
  });
  const peers = createPeersService({ repos, bus, secrets, logger });

  const providers = createProvidersService({
    repos,
    bus,
    secrets,
    resolveCommand,
    cacheDir: cacheRoot(),
  });
  const mcp = createMcpService(repos, { secrets, bus });
  // Connector tokens load once so Claude's synchronous launch map can attach them.
  void mcp.warmSecrets().catch(() => undefined);
  const todos = createTodoService({ repos, bus });
  const plugins = createPluginsService({
    repos,
    bus,
    mcp,
    pluginsDir: pluginsRoot(),
    cacheDir: cacheRoot(),
  });
  const brainStore = createBrainStore(repos.brain);
  const extraTools = createExtraTools({
    repos,
    settings: () => repos.settings.get(),
    providers,
    mcp,
    brain: {
      search: (input) => searchMemory(brainStore, input),
      add: (input) => brainStore.upsert(input),
    },
    todos,
    skills: {
      read: (projectId, name) => {
        const project = repos.projects.get(projectId);
        if (project === undefined) throw new Error('project not found');
        return loadSkill(project.path, name, {
          pluginRoots: pluginSkillRoots(repos),
          onWarning: () => undefined,
        });
      },
    },
    webFetch: createWebFetch(),
    diagnostics: createDiagnosticsTool({ manager: lsp }),
    webSearch: async (input) => {
      const service = searchHolder.service();
      if (service === null) throw new Error('web_search is unavailable');
      return createWebSearchTool(service)(input);
    },
    browserRead: async (action) => {
      const result = await browser.call({ method: 'read', action });
      if (result.method !== 'read') throw new Error('the browser read failed');
      return result.data;
    },
    browserNavigate: async (input) => {
      // The origin rule is mode aware, so it is decided here where the thread's mode is
      // known: a public origin always allows, a private one needs an approval unless the
      // user already granted one, full auto allows it outright, and read-only refuses it.
      // An allowed navigation carries `approved` so the pane is not asked a second time,
      // plus the mode so redirects during the load are graded the same way on the desktop.
      const settings = repos.settings.get();
      const decision = await decideBrowserOrigin({
        url: input.url,
        mode: input.mode,
        userInitiated: false,
        settings: settings.browser,
      });
      if (decision === 'deny') {
        throw new Error(
          `the browser origin policy refuses ${input.url}: ${
            input.mode === 'read-only'
              ? 'a read-only turn cannot open a private network address'
              : 'the origin is on the deny list'
          }`,
        );
      }
      if (decision === 'approve') {
        // The card lives on the pane, so this call is still attempted: the desktop view
        // raises the card and refuses the navigation. The outcome decides what the model
        // reads, because telling it "approval required" after a page loaded would be a lie.
        let probeError: unknown = null;
        const attempted = await browser
          .call({ method: 'navigate', url: input.url, mode: input.mode })
          .catch((error: unknown) => {
            probeError = error;
            return null;
          });
        if (attempted !== null && attempted.method === 'navigate') {
          return {
            url: attempted.url,
            title: attempted.title,
          };
        }
        if (browser.isTakenOver()) {
          throw new Error(
            'the user has taken over the browser; wait for them to release it before navigating',
          );
        }
        // Only the desktop's own approval refusal is reported as a pending card. Any
        // other failure (a denied origin the server has not seen yet, a load error)
        // is reported as itself, so the model does not wait on a card nobody raised.
        const probeReason = probeError instanceof Error ? probeError.message : 'navigation failed';
        if (!probeReason.startsWith('approval required')) {
          throw new Error(`browser navigation to ${input.url} failed: ${probeReason}`);
        }
        throw new Error(
          `approval required for ${input.url}: the Browser pane has a private address ` +
            'card waiting. Open the pane and wait for the user to allow it, then retry; or add the origin in Settings > ' +
            'Capabilities to allow it for this session.',
        );
      }
      const result = await browser.call({
        method: 'navigate',
        url: input.url,
        approved: true,
        mode: input.mode,
      });
      if (result.method !== 'navigate') throw new Error('the browser navigation failed');
      return { url: result.url, title: result.title };
    },
    browserAct: async (input) => {
      // Identity and risk grading come from the snapshot registry, never from the
      // model: the desktop re-resolves the exact backend node and refuses when its
      // live risk flags no longer match what the classifier approved.
      const entry = browserRefRegistry.entry(input.ref);
      const result = await browser.call({
        method: 'act',
        action: input.action,
        ref: input.ref,
        role: input.role,
        name: input.name,
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.key === undefined ? {} : { key: input.key }),
        ...(input.replace === undefined ? {} : { replace: input.replace }),
        ...(entry === undefined
          ? input.frameId === undefined
            ? {}
            : { frameId: input.frameId }
          : {
              ...(entry.backendId === undefined ? {} : { backendId: entry.backendId }),
              ...(entry.frameId === undefined ? {} : { frameId: entry.frameId }),
              expectedSubmit: entry.submit,
              expectedPassword: entry.password,
              expectedForm: entry.form,
              expectedUnclassified: entry.unclassified === true,
            }),
      });
      if (result.method !== 'act') throw new Error('the browser action failed');
      return {
        action: result.action,
        ref: result.ref,
        role: result.outcome.role ?? input.role,
        name: result.outcome.name ?? input.name,
        outcome: {
          ok: result.outcome.ok,
          ...(result.outcome.reason === undefined ? {} : { reason: result.outcome.reason }),
        },
      };
    },
    browserWait: async (input) => {
      const result = await browser.call({ method: 'wait', ...input });
      if (result.method !== 'wait') throw new Error('the browser wait failed');
      return {
        ok: result.outcome.ok,
        ...(result.outcome.reason === undefined ? {} : { reason: result.outcome.reason }),
        state: result.outcome.state,
      };
    },
    emit: (event) => bus.emit(event),
  });
  // The runner needs adapter deps and the subagent service needs the runner, so the
  // harness hook resolves the service through a holder assigned right after creation.
  let subagentsRef: Subagents | undefined;
  // Claude launches MCP servers itself; the map is read per session, so a connector
  // added or toggled in Plugins reaches the next Claude session without a restart.
  const adapterDeps = createAdapterDeps({
    logger: adapterLogger,
    resolveCommand,
    extraTool: extraTools.run,
    mcpServers: () => mcp.launchMap(),
    diagnostics: postEditDiagnostics,
    remoteExec: sshPool,
    subagentControl: async (request) => {
      if (subagentsRef === undefined) throw new Error('subagent service is not ready');
      return subagentsRef.control(request);
    },
    spawnSubagent: async (request) => {
      if (subagentsRef === undefined) throw new Error('subagent service is not ready');
      return subagentsRef.spawnFromTool(request);
    },
  });
  const runner = createRunner({
    repos,
    bus,
    logger,
    onLeaseClear: () => browser.setTakeover(false),
    secrets,
    settings: () => repos.settings.get(),
    search: {
      available: () => searchHolder.available(),
      provider: () => searchHolder.provider(),
    },
    createAdapter: (provider, secret) =>
      createAdapterForProvider(provider, adapterDeps, secret, options.adapterOverrides ?? {}),
  });
  runner.recoverOrphanedRuns();
  const recovered = await recoverOrphanedGoals({ repos, logger });
  logger.info('council recovery finished', {
    goals: recovered.goals,
    tasksFailed: recovered.tasksFailed,
    worktreesKept: recovered.worktreesKept,
    worktreesRemoved: recovered.worktreesRemoved,
  });
  // One child budget for the whole process: every parent and every resume draws on it.
  const budget = createRunningBudget(() => repos.settings.get().subagentConcurrency);
  const council = createCouncil({
    repos,
    bus,
    runner,
    logger,
    // Council runs unattended, so its runner answers child approvals through the runner.
    ports: {
      approve: (threadId, approvalId, decision) => runner.approve(threadId, approvalId, decision),
    },
  });
  const subagents = createSubagents({
    repos,
    bus,
    runner,
    logger,
    settings: () => repos.settings.get(),
    budget,
  });
  subagentsRef = subagents;
  subagents.recoverOrphaned();
  try {
    const renamed = backfillTitles(repos);
    if (renamed > 0) logger.info('legacy thread titles backfilled', { count: renamed });
  } catch (error) {
    logger.warn('thread title backfill failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const diagnostics: DiagnosticsInput = {
    version,
    startedAt,
    dbPath: file,
    repos,
    runner,
    warnings: () => warnings.list(),
    secretBridgeAvailable: secrets.available,
    diagnostics: (threadId) => {
      const thread = repos.threads.get(threadId);
      if (thread === undefined) return { files: [] };
      // A remote thread has no local language server: there is no checkout to read.
      try {
        requireLocalThread(repos, thread);
      } catch {
        return { files: [] };
      }
      const project = repos.projects.get(thread.projectId);
      const worktree = thread.worktreePath ?? project?.path;
      return worktree === undefined ? { files: [] } : lsp.summaryFor(worktree);
    },
    secretBackend: secrets.backend,
  };

  const commands: RpcHandlers = new Map([
    ...createCommandHandlers({ repos, bus, council, subagents, runner, mcp }),
    ...createSkillHandlers({ repos, bus }),
  ]);
  const terminals = new TerminalService({
    repos,
    onData: ({ threadId, terminalId, data }) => {
      bus.emit({ kind: 'event', type: 'terminal.data', threadId, payload: { terminalId, data } });
    },
    onWarning: (message) => {
      bus.emit({ kind: 'event', type: 'server.warning', payload: { message, code: 'pty' } });
    },
    logger,
    warnings,
  });

  const sockets = createRemoteSockets();
  // The tunnel service exists before both listeners so their pairing base can read the
  // relay URL. Its own target listener opens only inside start(), after the handlers
  // exist, so the closures below may name them before their declarations run.
  const tunnel = createRemoteTunnel({
    getRemote,
    saveRoute: (route) => {
      // The full remote object plus the new label, the shape of settings.set: the
      // emitted event keeps the renderer's draft and the server's remote in step, and
      // the running tunnel ignores the echo.
      const settings = repos.settings.patch({ remote: { ...remote, tunnelRoute: route } });
      bus.emit({ kind: 'event', type: 'settings.updated', payload: settings });
    },
    createListener: async () => {
      // The dedicated tunnel target listener: a tunnelled request looks loopback and
      // carries the visitor's Host, so every bearer endpoint refuses there and the
      // tunnel serves paired sessions only.
      const server = createHttpSurface({
        version,
        startedAt,
        webRoot,
        getRemote,
        sessions: repos.remoteSessions,
        pairing,
        verifyToken,
        verifySession: sessions.verify,
        sockets,
        allowSessionAuth: true,
        tunnelled: true,
        getTunnelHostname: () => tunnel.hostname(),
      });
      const attached = attachWebSocket(server, {
        handlers,
        bus,
        verifyToken,
        verifySession: sessions.verify,
        getRemote,
        getSettings,
        sockets,
        allowSessionAuth: true,
        tunnelled: true,
        getTunnelHostname: () => tunnel.hostname(),
        getRecentWarnings: () => recentWarnings,
      });
      try {
        await listen(server, '127.0.0.1', 0);
      } catch (error) {
        await attached.close();
        server.closeAllConnections();
        throw error;
      }
      const address = server.address();
      const port = address !== null && typeof address !== 'string' ? address.port : 0;
      return {
        target: `127.0.0.1:${port}`,
        close: async () => {
          await attached.close();
          server.closeIdleConnections();
          server.closeAllConnections();
          await closeHttp(server);
        },
      };
    },
    emitWarning,
    ...(options.tunnelClientFactory === undefined
      ? {}
      : { clientFactory: options.tunnelClientFactory }),
  });
  const httpServer = createHttpSurface({
    version,
    startedAt,
    webRoot,
    getRemote,
    sessions: repos.remoteSessions,
    pairing,
    verifyToken,
    verifySession: sessions.verify,
    sockets,
    allowSessionAuth: false,
    getTunnelUrl: () => tunnel.status().url,
  });
  const handlers = createRpcHandlers({
    repos,
    bus,
    browser,
    version,
    startedAt,
    dbPath: file,
    runner,
    providers,
    brain: { repos },
    commands,
    diagnostics,
    council,
    subagents,
    mcp,
    peers,
    search: searchHolder,
    tunnel,
    featureHandlers: [
      createTerminalHandlers(terminals),
      createTodoHandlers({ todos }),
      createFileHandlers({ repos }),
      createPluginHandlers({ plugins }),
      createMachineHandlers({ machines: repos.sshMachines, pool: sshPool, secrets, logger }),
      ...(options.featureHandlers ?? []),
    ],
  });
  const ws: AttachedWebSocket = attachWebSocket(httpServer, {
    handlers,
    bus,
    verifyToken,
    verifySession: sessions.verify,
    getRemote,
    getSettings,
    sockets,
    allowSessionAuth: false,
    getRecentWarnings: () => recentWarnings,
  });

  // The desktop listener stays on loopback at a stable OS assigned port. Remote access
  // is a second listener, so switching it off closes that socket instead of leaving the
  // LAN reachable until the app restarts.
  let remoteServer: Server | undefined;
  let remoteWs: AttachedWebSocket | undefined;
  let remotePort: number | undefined;

  const openRemoteListener = async (): Promise<void> => {
    if (!remote.enabled || remoteServer !== undefined) return;
    const server = createHttpSurface({
      version,
      startedAt,
      webRoot,
      getRemote,
      sessions: repos.remoteSessions,
      pairing,
      verifyToken,
      verifySession: sessions.verify,
      sockets,
      allowSessionAuth: true,
      getTunnelUrl: () => tunnel.status().url,
    });
    const attached = attachWebSocket(server, {
      handlers,
      bus,
      verifyToken,
      verifySession: sessions.verify,
      getRemote,
      getSettings,
      sockets,
      allowSessionAuth: true,
      getRecentWarnings: () => recentWarnings,
    });
    try {
      await listen(server, remote.bindHost, remote.port);
    } catch (error) {
      await attached.close();
      server.closeAllConnections();
      const detail = error instanceof Error ? error.message : String(error);
      emitWarning({
        message: `Remote access could not listen on ${remote.bindHost}:${remote.port} (${errorCode(error)}). ${detail}. The desktop stays on loopback.`,
        code: 'remote-bind-failed',
      });
      return;
    }
    const address = server.address();
    remoteServer = server;
    remoteWs = attached;
    remotePort = address !== null && typeof address !== 'string' ? address.port : undefined;
    // The listener is up, so the old bind and reconfigure failures are no longer true.
    pruneResolvedRemoteWarnings(recentWarnings);
    const boundPort = remotePort ?? remote.port;
    const publicHost = publicHostname(remote.publicUrl);
    if (
      process.platform === 'linux' &&
      publicHost !== undefined &&
      !publicHostIsLocal(publicHost)
    ) {
      emitWarning({
        code: 'remote-firewall-hint',
        message: `Remote access is listening on ${remote.bindHost}:${boundPort}, but ${publicHost} is not an address of this machine. If a phone cannot connect, ${firewallAllowHint(boundPort)}.`,
      });
    }
  };

  const closeRemoteListener = async (): Promise<void> => {
    const server = remoteServer;
    const attached = remoteWs;
    remoteServer = undefined;
    remoteWs = undefined;
    remotePort = undefined;
    // Nothing is listening now, so a warning about the previous listener is history the
    // next socket must not be told; a fresh failure emits its own warning.
    pruneResolvedRemoteWarnings(recentWarnings);
    sockets.disconnectAllRemote();
    if (attached !== undefined) await attached.close();
    if (server !== undefined) {
      server.closeIdleConnections();
      server.closeAllConnections();
      await closeHttp(server);
    }
  };

  const reconfigureRemote = async (next: RemoteSettings): Promise<void> => {
    const previous = remote;
    remote = next;
    // The same predicate the renderer uses to clear a stale banner, so the two agree on
    // what a rebind is.
    if (!remoteListenerChanged(previous, next)) return;
    await closeRemoteListener();
    await openRemoteListener();
  };

  bus.subscribe((event) => {
    // A peer's settings must never move this machine's remote listener.
    if (event.peerId !== undefined) return;
    if (event.type !== 'settings.updated') return;
    const next = event.payload.remote;
    // reconfigureRemote runs first so the tunnel predicate reads the new settings; its
    // synchronous prefix replaces `remote` before any await.
    if (JSON.stringify(next) !== JSON.stringify(remote)) {
      void reconfigureRemote(next).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        emitWarning({
          message: `Remote access could not be reconfigured for ${next.bindHost}:${next.port} (${errorCode(error)}). ${detail}`,
          code: 'remote-reconfigure-failed',
        });
      });
    }
    // The tunnel predicate is cheap and idempotent while running, so every settings
    // change reaches it: a repeat click after a failure restarts the setup.
    void tunnel.reconfigure(next).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      emitWarning({
        message: `The remote access tunnel could not be reconfigured (${errorCode(error)}). ${detail}`,
        code: 'remote-tunnel-failed',
      });
    });
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    peers.dispose();
    await council.dispose();
    await subagents.dispose();
    await runner.disposeAll();
    mcp.dispose();
    sshPool.dispose();
    secrets.dispose();
    browser.dispose();
    await terminals.disposeAll();
    await lsp.dispose();
    await tunnel.dispose();
    await closeRemoteListener();
    await ws.close();
    httpServer.closeIdleConnections();
    httpServer.closeAllConnections();
    await closeHttp(httpServer);
    closeDb(db);
    await adapterLogger.close().catch(() => undefined);
    if (options.logger === undefined) await logger.close().catch(() => undefined);
  };

  const host = '127.0.0.1';
  try {
    await listen(httpServer, host, options.port ?? 0);
  } catch (error) {
    await close();
    throw error;
  }
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    await close();
    throw new Error('server did not bind a TCP port');
  }
  const port = (address as AddressInfo).port;
  await openRemoteListener();
  // The tunnel predicate decides at boot: a persisted consent with remote access on
  // starts the setup, everything else keeps it off.
  void tunnel.reconfigure(remote);
  // Persisted links open after both listeners are up, so a reconnect never races a
  // half-started server. Each link is independent; a peer that is down is reported
  // disconnected and retried without blocking startup or local RPC.
  peers.start();

  if (options.writeServerJson !== false) {
    try {
      writeServerJson({ port, token, pid: process.pid, startedAt, remotePort: remotePort ?? null });
    } catch (error) {
      await close();
      throw error;
    }
  }

  return {
    port,
    host,
    token,
    dbPath: file,
    db,
    repos,
    bus,
    handlers,
    httpServer,
    runner,
    providers,
    secrets,
    browser,
    mcp,
    get remote() {
      return remote;
    },
    get remotePort() {
      return remotePort;
    },
    webRoot,
    close,
  };
}
