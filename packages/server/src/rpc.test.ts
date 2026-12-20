import type { AdapterSession, Message, ServerEvent } from '@tuffcode/contracts';
import { AdapterUnavailableError, RPC_METHODS, methods } from '@tuffcode/contracts';
import { cacheRoot } from '@tuffcode/shared';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Browser } from './browser/bridge.js';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandHandlers } from './commands/handlers.js';
import type { TurnUsageInput } from './db/repos/turn-usage.js';
import { createEventBus, type EventBus } from './events.js';
import { RpcError } from './errors.js';
import { createProvidersService } from './providers/service.js';
import { createRpcHandlers, dispatch, type RpcHandler, type RpcHandlers } from './rpc.js';
import { createRunner, type Runner } from './runner/runner.js';
import { createSecretBridge } from './secrets/bridge.js';
import { createSkillHandlers } from './skills/handlers.js';
import { createTestContext, silentLogger, type TestContext } from './test-support.js';

const IMPLEMENTED = [
  'app.health',
  'brain.delete',
  'brain.graph',
  'brain.link',
  'brain.list',
  'brain.preview',
  'brain.reset',
  'brain.upsert',
  'browser.get',
  'browser.takeover',
  'checkpoints.create',
  'checkpoints.list',
  'checkpoints.revert',
  'commands.list',
  'commands.run',
  'comments.add',
  'comments.list',
  'comments.resolve',
  'diagnostics.export',
  'diagnostics.get',
  'diff.applyHunks',
  'diff.get',
  'diff.hunks',
  'git.checks',
  'git.commit',
  'git.pr',
  'git.push',
  'memory.search',
  'messages.list',
  'models.list',
  'projects.add',
  'projects.list',
  'projects.refresh',
  'projects.remove',
  'prompt.preview',
  'providers.list',
  'providers.login',
  'providers.loginCancel',
  'providers.modelAdd',
  'providers.models',
  'providers.remove',
  'providers.test',
  'providers.upsert',
  'remote.interfaces',
  'settings.get',
  'settings.set',
  'skills.list',
  'skills.read',
  'threads.active',
  'threads.approve',
  'threads.context',
  'threads.create',
  'threads.dashboard',
  'threads.delete',
  'threads.events',
  'threads.get',
  'threads.interrupt',
  'threads.list',
  'threads.search',
  'threads.send',
  'threads.sendNow',
  'threads.steer',
  'threads.steerCancel',
  'threads.update',
  'usage.get',
];

const DEFERRED = [
  'council.start',
  'council.cancel',
  'council.status',
  'council.approvePlan',
  'council.revisePlan',
  'council.answerEscalation',
];

const TERMINAL = ['terminal.open', 'terminal.input', 'terminal.resize', 'terminal.close'];

/** Seeds a project and a thread for the usage tests; the fixture owns the database. */
function seedUsageThread(ctx: TestContext, threadId: string): void {
  const now = new Date().toISOString();
  ctx.repos.projects.add({
    id: `prj_${threadId}`,
    name: threadId,
    path: join(ctx.env.root, threadId),
    defaultBranch: 'main',
    createdAt: now,
  });
  ctx.repos.threads.create({
    id: threadId,
    projectId: `prj_${threadId}`,
    parentThreadId: null,
    title: threadId,
    providerId: 'prv_test',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: null,
    branch: null,
    baseBranch: null,
    createdAt: now,
    updatedAt: now,
  });
}

/** Seeds one usage row, with a turn because the table references it. */
function seedUsage(
  ctx: TestContext,
  threadId: string,
  turnId: string,
  overrides: Partial<TurnUsageInput> = {},
): void {
  const now = new Date().toISOString();
  ctx.repos.turns.create({
    id: turnId,
    threadId,
    status: 'running',
    injectedIds: [],
    createdAt: now,
  });
  ctx.repos.turnUsage.upsert({
    turnId,
    threadId,
    providerId: 'prv_test',
    modelId: 'model-x',
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    costUsd: null,
    costSource: 'unknown',
    createdAt: now,
    ...overrides,
  });
}

/** Writes the cached models.dev index the handler reads for cache savings. */
function writePriceIndex(): void {
  mkdirSync(cacheRoot(), { recursive: true });
  writeFileSync(
    join(cacheRoot(), 'models-dev.json'),
    JSON.stringify({
      fetchedAt: Date.now(),
      index: {
        'model-x': {
          c: 128000,
          o: 8192,
          t: true,
          r: false,
          v: false,
          p: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
        },
      },
    }),
  );
}

interface HandlersFixture {
  ctx: TestContext;
  handlers: RpcHandlers;
  bus: EventBus;
  runner: Runner;
  events: ServerEvent[];
}

function makeHandlers(
  options: {
    createAdapter?: () => Promise<AdapterSession>;
    featureHandlers?: readonly RpcHandlers[];
  } = {},
): HandlersFixture {
  const ctx = createTestContext();
  const bus = createEventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const secrets = createSecretBridge(undefined);
  const providers = createProvidersService({
    repos: ctx.repos,
    bus,
    secrets,
    resolveCommand: async () => null,
  });
  const runner = createRunner({
    repos: ctx.repos,
    bus,
    logger: silentLogger(),
    secrets,
    settings: () => ctx.repos.settings.get(),
    createAdapter:
      options.createAdapter ??
      (async () => {
        throw new AdapterUnavailableError('prv_test', 'install the CLI');
      }),
  });
  const commands: RpcHandlers = new Map([
    ...createCommandHandlers({ repos: ctx.repos, bus }),
    ...createSkillHandlers({ repos: ctx.repos, bus }),
  ]);
  const browser: Browser = {
    available: true,
    call: async () => {
      throw new Error('the browser bridge is not used in this test');
    },
    onState: () => () => undefined,
    onTakeover: () => () => undefined,
    isTakenOver: () => false,
    setTakeover: () => undefined,
    dispose: () => undefined,
  };
  const handlers = createRpcHandlers({
    repos: ctx.repos,
    bus,
    browser,
    version: '0.1.0',
    startedAt: Date.now(),
    dbPath: ctx.env.root,
    runner,
    providers,
    brain: { repos: ctx.repos },
    commands,
    diagnostics: {
      version: '0.1.0',
      startedAt: Date.now(),
      dbPath: ctx.env.root,
      repos: ctx.repos,
      runner,
      warnings: () => [],
      secretBridgeAvailable: false,
    secretBackend: 'none',
    },
    featureHandlers: options.featureHandlers ?? [],
  });
  return { ctx, handlers, bus, runner, events };
}

describe('rpc registry', () => {
  const fixtures: HandlersFixture[] = [];

  function fixture(options: Parameters<typeof makeHandlers>[0] = {}): HandlersFixture {
    const built = makeHandlers(options);
    fixtures.push(built);
    return built;
  }

  afterEach(async () => {
    for (const built of fixtures.splice(0)) {
      await built.runner.disposeAll();
      built.ctx.dispose();
    }
  });

  it('registers exactly the implemented methods and nothing else', () => {
    const { handlers } = fixture();
    expect([...handlers.keys()].toSorted()).toEqual(IMPLEMENTED);
    for (const method of handlers.keys()) {
      expect(RPC_METHODS).toContain(method);
    }
    for (const method of [...DEFERRED, ...TERMINAL]) {
      expect(handlers.has(method)).toBe(false);
    }
  });

  it('registers injected feature handlers and rejects duplicate methods at startup', () => {
    const pty: RpcHandlers = new Map<string, RpcHandler>([
      ['terminal.open', () => ({ terminalId: 'term_1' })],
    ]);
    const { handlers } = fixture({ featureHandlers: [pty] });
    expect(handlers.has('terminal.open')).toBe(true);
    expect(handlers.has('terminal.input')).toBe(false);

    expect(() =>
      makeHandlers({
        featureHandlers: [new Map<string, RpcHandler>([['app.health', () => ({})]])],
      }),
    ).toThrow('duplicate RPC method registration: app.health');
  });

  it('answers app.health with the process facts', async () => {
    const { ctx, handlers } = fixture();
    const response = await dispatch(handlers, {
      id: 'health',
      method: 'app.health',
      params: {},
    });
    expect(response).toMatchObject({
      id: 'health',
      ok: true,
      result: { version: '0.1.0', pid: process.pid, dbPath: ctx.env.root },
    });
  });

  it('rejects unknown methods and invalid params as bad-request', async () => {
    const { handlers } = fixture();
    const unknown = await dispatch(handlers, {
      id: 'unknown',
      method: 'council.start',
      params: {},
    });
    expect(unknown).toEqual({
      id: 'unknown',
      ok: false,
      error: { code: 'bad-request', message: 'unknown method: council.start' },
    });

    const invalid = await dispatch(handlers, {
      id: 'invalid',
      method: 'projects.add',
      params: {},
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe('bad-request');
  });

  it('maps RpcError codes and hides unexpected errors', async () => {
    const notFoundHandlers: RpcHandlers = new Map<string, RpcHandler>([
      [
        'app.health',
        () => {
          throw new RpcError('not-found', 'missing thing');
        },
      ],
    ]);
    expect(await dispatch(notFoundHandlers, { id: 'a', method: 'app.health', params: {} })).toEqual(
      { id: 'a', ok: false, error: { code: 'not-found', message: 'missing thing' } },
    );

    const crashingHandlers: RpcHandlers = new Map<string, RpcHandler>([
      [
        'app.health',
        () => {
          throw new Error('secret stack at C:/tmp/private.ts');
        },
      ],
    ]);
    const internal = await dispatch(crashingHandlers, {
      id: 'b',
      method: 'app.health',
      params: {},
    });
    expect(internal).toEqual({
      id: 'b',
      ok: false,
      error: { code: 'internal', message: 'internal error' },
    });
    expect(JSON.stringify(internal)).not.toContain('secret');
  });

  it('rejects a handler result that does not match the contract', async () => {
    const badHandlers: RpcHandlers = new Map<string, RpcHandler>([
      ['app.health', () => ({ version: 1 })],
    ]);
    expect(await dispatch(badHandlers, { id: 'c', method: 'app.health', params: {} })).toEqual({
      id: 'c',
      ok: false,
      error: { code: 'internal', message: 'handler returned an invalid result' },
    });
  });

  it('persists settings and broadcasts the change', async () => {
    const { ctx, handlers, bus } = fixture();
    const events: ServerEvent[] = [];
    bus.subscribe((event) => events.push(event));
    const response = await dispatch(handlers, {
      id: 'set',
      method: 'settings.set',
      params: { patch: { theme: 'light' } },
    });
    expect(response.ok).toBe(true);
    expect(ctx.repos.settings.get().theme).toBe('light');
    expect(events.some((event) => event.type === 'settings.updated')).toBe(true);
  });

  it('lists thread messages in order and rejects an unknown thread', async () => {
    const { ctx, handlers } = fixture();
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });
    ctx.repos.threads.create({
      id: 'thr_a',
      projectId: 'prj_a',
      parentThreadId: null,
      title: 'thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    ctx.repos.messages.add({
      id: 'msg_2',
      threadId: 'thr_a',
      role: 'assistant',
      content: 'second',
      createdAt: '2026-11-24T10:00:02.000Z',
    });
    ctx.repos.messages.add({
      id: 'msg_1',
      threadId: 'thr_a',
      role: 'user',
      content: 'first',
      createdAt: '2026-11-24T10:00:01.000Z',
    });

    const listed = await dispatch(handlers, {
      id: 'list',
      method: 'messages.list',
      params: { threadId: 'thr_a' },
    });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const messages = listed.result as Message[];
      expect(messages.map((message) => message.id)).toEqual(['msg_1', 'msg_2']);
    }

    const missing = await dispatch(handlers, {
      id: 'missing',
      method: 'messages.list',
      params: { threadId: 'thr_missing' },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('not-found');
  });

  it('returns per-turn usage and the thread total', async () => {
    const { ctx, handlers } = fixture();
    const now = '2026-11-24T10:00:00.000Z';
    ctx.repos.projects.add({
      id: 'prj_usage',
      name: 'usage',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: now,
    });
    ctx.repos.threads.create({
      id: 'thr_usage',
      projectId: 'prj_usage',
      parentThreadId: null,
      title: 'usage',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const [turnId, inputTokens, outputTokens] of [
      ['turn_1', 10, 2],
      ['turn_2', 20, 3],
    ] as const) {
      ctx.repos.turns.create({
        id: turnId,
        threadId: 'thr_usage',
        status: 'running',
        injectedIds: [],
        createdAt: now,
      });
      ctx.repos.turnUsage.upsert({
        turnId,
        threadId: 'thr_usage',
        providerId: 'prv_test',
        modelId: 'model-x',
        inputTokens,
        cachedInputTokens: 1,
        cacheWriteInputTokens: 0,
        outputTokens,
        reasoningOutputTokens: 1,
        costUsd: null,
        costSource: 'unknown',
        createdAt: now,
      });
    }

    const response = await dispatch(handlers, {
      id: 'usage',
      method: 'usage.get',
      params: { threadId: 'thr_usage' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        turns: { turnId: string }[];
        total: { inputTokens: number; outputTokens: number; costUsd: number | null };
      };
      expect(result.turns.map((turn) => turn.turnId)).toEqual(['turn_1', 'turn_2']);
      expect(result.total).toMatchObject({ inputTokens: 30, outputTokens: 5, costUsd: null });
    }

    const missing = await dispatch(handlers, {
      id: 'usage-missing',
      method: 'usage.get',
      params: { threadId: 'thr_missing' },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('not-found');
  });

  it('computes cache savings from the cached price and never for a reported cost', async () => {
    const { ctx, handlers } = fixture();
    seedUsageThread(ctx, 'thr_savings');
    writePriceIndex();
    seedUsage(ctx, 'thr_savings', 'turn_saving', {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
    });
    seedUsage(ctx, 'thr_savings', 'turn_reported', {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      costUsd: 0.5,
      costSource: 'reported',
    });

    const response = await dispatch(handlers, {
      id: 'savings',
      method: 'usage.get',
      params: { threadId: 'thr_savings' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        turns: { turnId: string; cacheSavingsUsd: number | null }[];
        total: { costUsd: number | null; cacheSavingsUsd: number | null };
      };
      const saving = result.turns.find((turn) => turn.turnId === 'turn_saving');
      const reported = result.turns.find((turn) => turn.turnId === 'turn_reported');
      expect(saving?.cacheSavingsUsd).toBeCloseTo(0.36);
      expect(reported?.cacheSavingsUsd).toBeNull();
      expect(result.total.costUsd).toBe(0.5);
      expect(result.total.cacheSavingsUsd).toBeCloseTo(0.36);
    }
  });

  it('returns null cache savings when the price is unknown', async () => {
    const { ctx, handlers } = fixture();
    seedUsageThread(ctx, 'thr_no_price');
    seedUsage(ctx, 'thr_no_price', 'turn_no_price', { cachedInputTokens: 400_000 });

    const response = await dispatch(handlers, {
      id: 'no-price',
      method: 'usage.get',
      params: { threadId: 'thr_no_price' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        turns: { cacheSavingsUsd: number | null }[];
        total: { cacheSavingsUsd: number | null };
      };
      expect(result.turns[0]?.cacheSavingsUsd).toBeNull();
      expect(result.total.cacheSavingsUsd).toBeNull();
    }
  });

  it('estimates cost for a priced model at read time and keeps provenance honest', async () => {
    const { ctx, handlers } = fixture();
    const now = new Date().toISOString();
    ctx.repos.providers.upsert({
      id: 'prv_openai',
      kind: 'openai-compatible',
      label: 'OpenAI',
      config: {},
    });
    ctx.repos.providers.upsert({
      id: 'prv_claude',
      kind: 'claude',
      label: 'Claude',
      config: {},
    });
    for (const [threadId, providerId] of [
      ['thr_est', 'prv_openai'],
      ['thr_claude', 'prv_claude'],
    ] as const) {
      ctx.repos.projects.add({
        id: `prj_${threadId}`,
        name: threadId,
        path: join(ctx.env.root, threadId),
        defaultBranch: 'main',
        createdAt: now,
      });
      ctx.repos.threads.create({
        id: threadId,
        projectId: `prj_${threadId}`,
        parentThreadId: null,
        title: threadId,
        providerId,
        modelId: 'model-x',
        executionMode: 'work',
        permissionMode: 'ask',
        status: 'idle',
        worktreePath: null,
        branch: null,
        baseBranch: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    writePriceIndex();
    // OpenAI-compatible frame: input includes cache reads. A priced model with no
    // reported cost fills the estimate in at read time as 'estimated'.
    seedUsage(ctx, 'thr_est', 'turn_est', {
      providerId: 'prv_openai',
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
    });
    // An unknown model on the same kind: the estimate stays null and so does the cost.
    seedUsage(ctx, 'thr_est', 'turn_unknown', {
      providerId: 'prv_openai',
      modelId: 'no-price-model',
    });
    // Claude frame with a reported cost: the stored provenance stays as it is.
    seedUsage(ctx, 'thr_claude', 'turn_reported', {
      providerId: 'prv_claude',
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      costUsd: 0.5,
      costSource: 'reported',
    });

    const response = await dispatch(handlers, {
      id: 'est',
      method: 'usage.get',
      params: { threadId: 'thr_est' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        turns: {
          turnId: string;
          costUsd: number | null;
          costSource: string;
          cacheHitRate: number | null;
          cacheWriteRate: number | null;
        }[];
        total: { costUsd: number | null; cacheHitRate: number | null };
      };
      const estimated = result.turns.find((turn) => turn.turnId === 'turn_est');
      // 600k uncached at the input price plus 400k cached at the cache-read price.
      expect(estimated?.costUsd).toBeCloseTo(0.64);
      expect(estimated?.costSource).toBe('estimated');
      // The inclusive shape reads the hit rate over the full input.
      expect(estimated?.cacheHitRate).toBeCloseTo(0.4);
      expect(estimated?.cacheWriteRate).toBe(0);
      const unknown = result.turns.find((turn) => turn.turnId === 'turn_unknown');
      expect(unknown?.costUsd).toBeNull();
      expect(unknown?.costSource).toBe('unknown');
      expect(unknown?.cacheHitRate).toBeNull();
      expect(unknown?.cacheWriteRate).toBeNull();
      expect(result.total.costUsd).toBeCloseTo(0.64);
      expect(result.total.cacheHitRate).toBeCloseTo(0.4);
    }

    const claude = await dispatch(handlers, {
      id: 'claude',
      method: 'usage.get',
      params: { threadId: 'thr_claude' },
    });
    expect(claude.ok).toBe(true);
    if (claude.ok) {
      const result = claude.result as {
        turns: { costUsd: number | null; costSource: string; cacheHitRate: number | null }[];
      };
      expect(result.turns[0]?.costUsd).toBe(0.5);
      expect(result.turns[0]?.costSource).toBe('reported');
      // The claude kind reads input already excluding cache reads, so the rate spans
      // input plus the cached part.
      expect(result.turns[0]?.cacheHitRate).toBeCloseTo(400_000 / 1_400_000);
    }
  });

  it('returns the app-wide day total and excludes yesterday', async () => {
    const { ctx, handlers } = fixture();
    seedUsageThread(ctx, 'thr_day');
    seedUsageThread(ctx, 'thr_day_2');
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    seedUsage(ctx, 'thr_day', 'turn_day_1', {
      inputTokens: 10,
      outputTokens: 2,
      reasoningOutputTokens: 1,
      costUsd: 0.2,
      costSource: 'reported',
    });
    seedUsage(ctx, 'thr_day_2', 'turn_day_2', {
      inputTokens: 20,
      outputTokens: 3,
      reasoningOutputTokens: 1,
      costUsd: 0.3,
      costSource: 'reported',
    });
    seedUsage(ctx, 'thr_day', 'turn_yesterday', {
      inputTokens: 999,
      costUsd: 9,
      costSource: 'reported',
      createdAt: yesterday,
    });

    const response = await dispatch(handlers, {
      id: 'day',
      method: 'usage.get',
      params: { threadId: 'thr_day' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        today: { usd: number; tokens: number; turns: number };
      };
      expect(result.today).toEqual({ usd: 0.5, tokens: 37, turns: 2 });
    }
  });

  it('returns zero day totals for a thread with no usage', async () => {
    const { ctx, handlers } = fixture();
    seedUsageThread(ctx, 'thr_empty');

    const response = await dispatch(handlers, {
      id: 'empty',
      method: 'usage.get',
      params: { threadId: 'thr_empty' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      const result = response.result as {
        today: { usd: number; tokens: number; turns: number };
      };
      expect(result.today).toEqual({ usd: 0, tokens: 0, turns: 0 });
    }
  });

  it('returns a turn id from threads.send while the run is still in flight', async () => {
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const adapter: AdapterSession = {
      id: 'sess_rpc',
      providerId: 'prv_test',
      capabilities: { tools: true, approvals: true, resume: false, models: false },
      serverTools: {
        subagent: true,
        extra: true,
        todo: true,
        skill: true,
        webFetch: true,
        webSearch: true,
        browser: true,
        mcp: true,
      },
      send: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await release;
            return { done: true, value: undefined };
          },
        }),
      }),
      approve: () => undefined,
      interrupt: async () => undefined,
      dispose: async () => undefined,
    };
    const { ctx, handlers } = fixture({ createAdapter: async () => adapter });
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });
    ctx.repos.providers.upsert({ id: 'prv_test', kind: 'claude', label: 'Test', config: {} });
    ctx.repos.threads.create({
      id: 'thr_a',
      projectId: 'prj_a',
      parentThreadId: null,
      title: 'thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: ctx.env.root,
      branch: null,
      baseBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const response = await dispatch(handlers, {
      id: 'send',
      method: 'threads.send',
      params: { id: 'thr_a', text: 'hello' },
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.result).toEqual({ turnId: expect.stringMatching(/^turn_/) });
    }
    expect(ctx.repos.threads.get('thr_a')?.status).toBe('running');
    resolve();
  });

  it('answers threads.steer with the accepted frame and refuses a stale turn id', async () => {
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const steered: { steerId: string; text: string }[] = [];
    const adapter: AdapterSession = {
      id: 'sess_steer',
      providerId: 'prv_test',
      capabilities: { tools: true, approvals: true, resume: false, models: false, steer: true },
      serverTools: {
        subagent: true,
        extra: true,
        todo: true,
        skill: true,
        webFetch: true,
        webSearch: true,
        browser: true,
        mcp: true,
      },
      send: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await release;
            return { done: true, value: undefined };
          },
        }),
      }),
      steer: (entry) => {
        steered.push(entry);
        return true;
      },
      cancelSteer: () => true,
      approve: () => undefined,
      interrupt: async () => undefined,
      dispose: async () => undefined,
    };
    const { ctx, handlers } = fixture({ createAdapter: async () => adapter });
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });
    ctx.repos.providers.upsert({ id: 'prv_test', kind: 'claude', label: 'Test', config: {} });
    ctx.repos.threads.create({
      id: 'thr_a',
      projectId: 'prj_a',
      parentThreadId: null,
      title: 'thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: ctx.env.root,
      branch: null,
      baseBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const sent = await dispatch(handlers, {
      id: 'send',
      method: 'threads.send',
      params: { id: 'thr_a', text: 'hello' },
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    const { turnId } = sent.result as { turnId: string };

    // The frame the client receives, not the handler's internal return value.
    const accepted = await dispatch(handlers, {
      id: 'steer',
      method: 'threads.steer',
      params: { id: 'thr_a', turnId, text: 'focus on tests' },
    });
    expect(accepted).toEqual({
      id: 'steer',
      ok: true,
      result: {
        accepted: true,
        turnId,
        steerId: expect.stringMatching(/^str_/),
      },
    });
    expect(steered).toEqual([
      { steerId: expect.stringMatching(/^str_/), text: 'focus on tests' },
    ]);

    const stale = await dispatch(handlers, {
      id: 'stale',
      method: 'threads.steer',
      params: { id: 'thr_a', turnId: 'turn_stale', text: 'too late' },
    });
    expect(stale).toEqual({
      id: 'stale',
      ok: false,
      error: { code: 'turn-mismatch', message: expect.any(String) },
    });

    resolve();
  });

  it('reports a provider-unavailable failure through threads.send', async () => {
    const { ctx, handlers } = fixture();
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });
    ctx.repos.providers.upsert({ id: 'prv_test', kind: 'claude', label: 'Test', config: {} });
    ctx.repos.threads.create({
      id: 'thr_a',
      projectId: 'prj_a',
      parentThreadId: null,
      title: 'thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: ctx.env.root,
      branch: null,
      baseBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const response = await dispatch(handlers, {
      id: 'send',
      method: 'threads.send',
      params: { id: 'thr_a', text: 'hello' },
    });
    expect(response.ok).toBe(false);
    if (!response.ok) {
      expect(response.error.code).toBe('provider-unavailable');
      expect(response.error.message).toContain('install the CLI');
    }
    expect(ctx.repos.threads.get('thr_a')?.status).toBe('failed');
  });

  it('pages threads.events with an exclusive cursor and an exact hasMore', async () => {
    const { ctx, handlers } = fixture();
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });
    ctx.repos.threads.create({
      id: 'thr_a',
      projectId: 'prj_a',
      parentThreadId: null,
      title: 'thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // 201 rows keep the fixture cheap: one full 200-row page plus one. Each append
    // is its own SQLite transaction, so a slow CI disk pays per row.
    for (let index = 1; index <= 201; index += 1) {
      ctx.repos.events.append('thr_a', 'text.delta', {
        type: 'text.delta',
        turnId: 'turn-1',
        text: `chunk ${index}`,
      });
    }

    const first = await dispatch(handlers, {
      id: 'page-1',
      method: 'threads.events',
      params: { id: 'thr_a', sinceSeq: 0 },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstPage = methods['threads.events'].result.parse(first.result);
    expect(firstPage.events).toHaveLength(200);
    expect(firstPage.events[0]?.seq).toBe(1);
    expect(firstPage.events.at(-1)?.seq).toBe(200);
    expect(firstPage.hasMore).toBe(true);

    const second = await dispatch(handlers, {
      id: 'page-2',
      method: 'threads.events',
      params: { id: 'thr_a', sinceSeq: 200 },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const secondPage = methods['threads.events'].result.parse(second.result);
    // The cursor is exclusive: 200 is not repeated, 201 is the only row left.
    expect(secondPage.events.map((event) => event.seq)).toEqual([201]);
    expect(secondPage.hasMore).toBe(false);

    const small = await dispatch(handlers, {
      id: 'page-small',
      method: 'threads.events',
      params: { id: 'thr_a', sinceSeq: 0, limit: 50 },
    });
    expect(small.ok).toBe(true);
    if (!small.ok) return;
    const smallPage = methods['threads.events'].result.parse(small.result);
    expect(smallPage.events[0]?.seq).toBe(1);
    expect(smallPage.events.at(-1)?.seq).toBe(50);
    expect(smallPage.events).toHaveLength(50);
    expect(smallPage.hasMore).toBe(true);

    const exhausted = await dispatch(handlers, {
      id: 'page-3',
      method: 'threads.events',
      params: { id: 'thr_a', sinceSeq: 201 },
    });
    expect(exhausted.ok).toBe(true);
    if (!exhausted.ok) return;
    const exhaustedPage = methods['threads.events'].result.parse(exhausted.result);
    expect(exhaustedPage.events).toHaveLength(0);
    expect(exhaustedPage.hasMore).toBe(false);
  });

  it('answers threads.dashboard across projects with an approval, a stall and a failure', async () => {
    const { ctx, handlers } = fixture();
    const now = new Date();
    const nowIso = now.toISOString();
    const oldIso = new Date(now.getTime() - 10 * 60_000).toISOString();
    ctx.repos.projects.add({
      id: 'prj_a',
      name: 'alpha',
      path: join(ctx.env.root, 'alpha'),
      defaultBranch: 'main',
      createdAt: nowIso,
    });
    ctx.repos.projects.add({
      id: 'prj_b',
      name: 'beta',
      path: join(ctx.env.root, 'beta'),
      defaultBranch: 'main',
      createdAt: nowIso,
    });
    const addThread = (
      id: string,
      projectId: string,
      status: 'idle' | 'running' | 'needs-approval' | 'failed',
      parentThreadId: string | null = null,
    ): void => {
      ctx.repos.threads.create({
        id,
        projectId,
        parentThreadId,
        title: 'thread ' + id,
        providerId: 'prv_test',
        modelId: 'model-x',
        executionMode: 'work',
        permissionMode: 'ask',
        status,
        worktreePath: null,
        branch: null,
        baseBranch: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    };
    addThread('thr_approval', 'prj_a', 'needs-approval');
    addThread('thr_stalled', 'prj_a', 'running');
    addThread('thr_failed', 'prj_b', 'failed');
    // A child thread must not appear: its parent already answers for it.
    addThread('thr_child', 'prj_b', 'failed', 'thr_failed');

    ctx.repos.events.append(
      'thr_stalled',
      'turn.started',
      { type: 'turn.started', turnId: 'turn_1' },
      oldIso,
    );
    ctx.repos.events.append(
      'thr_failed',
      'turn.finished',
      { type: 'turn.finished', turnId: 'turn_1', reason: 'error' },
      nowIso,
    );
    ctx.repos.approvals.create({
      id: 'apr_1',
      threadId: 'thr_approval',
      toolCallId: 'call_1',
      toolName: 'bash',
      input: { command: 'echo tuffcode-ok' },
      createdAt: nowIso,
    });

    const response = await dispatch(handlers, {
      id: 'dashboard',
      method: 'threads.dashboard',
      params: {},
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const dashboard = methods['threads.dashboard'].result.parse(response.result);
    expect(dashboard.threads.map((entry) => entry.threadId)).toEqual([
      'thr_approval',
      'thr_stalled',
      'thr_failed',
    ]);

    const [approval, stalled, failed] = dashboard.threads;
    expect(approval).toMatchObject({
      projectId: 'prj_a',
      projectName: 'alpha',
      status: 'needs-approval',
      lastEventAt: null,
      stalled: false,
      pendingApprovals: [
        { approvalId: 'apr_1', toolName: 'bash', inputSummary: 'bash: echo tuffcode-ok' },
      ],
    });
    expect(stalled).toMatchObject({
      projectName: 'alpha',
      status: 'running',
      lastEventAt: oldIso,
      stalled: true,
      pendingApprovals: [],
    });
    expect(failed).toMatchObject({
      projectName: 'beta',
      status: 'failed',
      lastEventAt: nowIso,
      stalled: false,
    });
  });
});
