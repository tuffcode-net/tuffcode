import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { AdapterDeps, AdapterSession, ServerEvent } from '@tuffcode/contracts';
import { DEFAULT_REMOTE_SETTINGS } from '@tuffcode/contracts';
import { serverJsonPath } from '@tuffcode/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, migrate, openDb } from './db/index.js';
import { createRepos } from './db/repos/index.js';
import { dispatch } from './rpc.js';
import { pruneResolvedRemoteWarnings, startServer, type RunningServer } from './server.js';
import type { SecretPort } from './secrets/bridge.js';
import { createTempEnv, type TempEnv } from './test-support.js';

const ISO = '2026-11-24T10:00:00.000Z';

/** A loopback port the remote listener can bind without racing another suite. */
async function freePort(): Promise<number> {
  const server = createServer();
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  if (port === 0) throw new Error('the probe listener reported no port');
  return port;
}

interface FakePort extends SecretPort {
  sent: unknown[];
  reply(message: unknown): void;
}

function createFakePort(): FakePort {
  const listeners: ((message?: unknown) => void)[] = [];
  const sent: unknown[] = [];
  return {
    sent,
    postMessage: (message) => {
      sent.push(message);
    },
    on: (event, listener) => {
      if (event === 'message') listeners.push(listener);
    },
    reply: (message) => {
      // Electron's utility process delivers parentPort payloads as a MessageEvent.
      for (const listener of listeners) listener(new MessageEvent('message', { data: message }));
    },
  };
}

/** Seeds one thread with a running turn, as a crash mid-turn would leave it. */
function seedOrphan(dbFile: string): void {
  const db = openDb(dbFile);
  migrate(db);
  const repos = createRepos(db);
  repos.projects.add({
    id: 'prj_a',
    name: 'alpha',
    path: 'C:/tmp/alpha',
    defaultBranch: 'main',
    createdAt: ISO,
  });
  repos.providers.upsert({ id: 'prv_a', kind: 'claude', label: 'Test', config: {} });
  repos.threads.create({
    id: 'thr_a',
    projectId: 'prj_a',
    parentThreadId: null,
    title: 'thread',
    providerId: 'prv_a',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'running',
    worktreePath: 'C:/tmp/alpha',
    branch: null,
    baseBranch: null,
    createdAt: ISO,
    updatedAt: ISO,
  });
  repos.turns.create({
    id: 'turn_a',
    threadId: 'thr_a',
    status: 'running',
    injectedIds: [],
    createdAt: ISO,
  });
  closeDb(db);
}

/** Seeds one idle thread plus MCP servers: two sharing a label, one solo, one disabled. */
function seedMcpServers(dbFile: string, root: string): void {
  const db = openDb(dbFile);
  migrate(db);
  const repos = createRepos(db);
  repos.projects.add({
    id: 'prj_a',
    name: 'alpha',
    path: root,
    defaultBranch: 'main',
    createdAt: ISO,
  });
  repos.providers.upsert({ id: 'prv_a', kind: 'claude', label: 'Test', config: {} });
  repos.threads.create({
    id: 'thr_a',
    projectId: 'prj_a',
    parentThreadId: null,
    title: 'thread',
    providerId: 'prv_a',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: root,
    branch: null,
    baseBranch: null,
    createdAt: ISO,
    updatedAt: ISO,
  });
  repos.mcp.upsert({
    id: 'mcp_on',
    label: 'files',
    command: 'node',
    args: ['server.js'],
    env: { ROOT: 'C:/work' },
  });
  repos.mcp.upsert({ id: 'mcp_dup', label: 'files', command: 'npx' });
  repos.mcp.upsert({ id: 'mcp_solo', label: 'solo', command: 'solo-mcp', args: ['--x'] });
  repos.mcp.upsert({ id: 'mcp_off', label: 'off', command: 'node', enabled: false });
  closeDb(db);
}

/** Seeds one provider whose stored model row carries the pre-fix default capability shape. */
function seedStaleCapabilities(dbFile: string): void {
  const db = openDb(dbFile);
  migrate(db);
  const repos = createRepos(db);
  repos.providers.upsert({
    id: 'prv_a',
    kind: 'openai-compatible',
    label: 'Gateway',
    config: { baseUrl: 'https://gateway.test' },
  });
  repos.providers.replaceModels('prv_a', [
    {
      modelId: 'gpt-6.1-sol',
      label: 'GPT 6.1 Sol',
      contextWindow: null,
      capabilities: { tools: true, vision: false, reasoning: false, reasoningEfforts: [] },
      isDefault: true,
    },
  ]);
  closeDb(db);
}

describe('server bootstrap', () => {
  let env: TempEnv | undefined;
  let running: RunningServer | undefined;

  afterEach(async () => {
    await running?.close();
    running = undefined;
    env?.dispose();
    env = undefined;
  });

  it('writes the server.json handshake and serves health on the bound port', async () => {
    env = createTempEnv();
    running = await startServer({ version: '2.0.0', dbFile: join(env.root, 'server.db') });

    const file = serverJsonPath();
    const info = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(info['port']).toBe(running.port);
    expect(info['token']).toBe(running.token);
    expect(info['pid']).toBe(process.pid);
    expect(typeof info['startedAt']).toBe('number');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    const health = await fetch(`http://127.0.0.1:${running.port}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as Record<string, unknown>;
    expect(body['ok']).toBe(true);
    expect(body['version']).toBe('2.0.0');
  });

  it('repairs a stale default capability row at boot so the provider toggle applies', async () => {
    env = createTempEnv();
    const dbFile = join(env.root, 'server.db');
    seedStaleCapabilities(dbFile);
    running = await startServer({ dbFile, writeServerJson: false });

    // The row predates the "unknown stays unknown" discovery contract, so boot must drop
    // the object instead of letting it keep answering for the model.
    const [row] = running.repos.providers.listModels('prv_a');
    expect(row?.modelId).toBe('gpt-6.1-sol');
    expect(row).not.toHaveProperty('capabilities');
  });

  it('closes idempotently', async () => {
    env = createTempEnv();
    running = await startServer({
      version: '2.0.0',
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
    });
    const server = running;
    await server.close();
    await expect(server.close()).resolves.toBeUndefined();
    expect(server.httpServer.listening).toBe(false);
    expect(server.runner.listActive()).toEqual([]);
  });

  it('registers the terminal handlers from the pty slice', async () => {
    env = createTempEnv();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
    });

    for (const method of ['terminal.open', 'terminal.input', 'terminal.resize', 'terminal.close']) {
      expect(running.handlers.has(method)).toBe(true);
    }
  });

  it('registers the council handlers', async () => {
    env = createTempEnv();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
    });

    for (const method of [
      'council.start',
      'council.cancel',
      'council.status',
      'council.approvePlan',
      'council.revisePlan',
      'council.answerEscalation',
    ]) {
      expect(running.handlers.has(method)).toBe(true);
    }
  });

  it('exposes the MCP service and answers mcp.list with no servers', async () => {
    env = createTempEnv();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
    });

    expect(running.mcp.list()).toEqual([]);
    await expect(
      dispatch(running.handlers, { id: 'mcp-list', method: 'mcp.list', params: {} }),
    ).resolves.toEqual({ id: 'mcp-list', ok: true, result: [] });
  });

  it('passes only enabled MCP servers to the adapter with unique keys', async () => {
    env = createTempEnv();
    const dbFile = join(env.root, 'server.db');
    seedMcpServers(dbFile, env.root);

    let captured: AdapterDeps | undefined;
    const session: AdapterSession = {
      id: 'sess_mcp',
      providerId: 'prv_a',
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
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
      approve: () => undefined,
      interrupt: async () => undefined,
      dispose: async () => undefined,
    };
    running = await startServer({
      dbFile,
      writeServerJson: false,
      adapterOverrides: {
        factories: {
          claude: async (_provider, deps) => {
            captured = deps;
            return session;
          },
        },
      },
    });

    const response = await dispatch(running.handlers, {
      id: 'send',
      method: 'threads.send',
      params: { id: 'thr_a', text: 'hello' },
    });
    expect(response.ok).toBe(true);
    await vi.waitFor(() => expect(captured).toBeDefined());
    expect(captured?.mcpServers?.()).toEqual({
      'files-mcp_on': { command: 'node', args: ['server.js'], env: { ROOT: 'C:/work' } },
      'files-mcp_dup': { command: 'npx', args: [], env: {} },
      solo: { command: 'solo-mcp', args: ['--x'], env: {} },
    });
  });

  it('wires the secret bridge and the runner from a parent port', async () => {
    env = createTempEnv();
    const port = createFakePort();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
      parentPort: port,
    });

    expect(running.secrets.available).toBe(true);
    expect(running.runner.listActive()).toEqual([]);
    expect(running.providers.list()).toEqual([]);

    const pending = running.secrets.get('provider:prv_a');
    // Boot also reads the search key, so the provider request is not necessarily first.
    const request = port.sent
      .map((entry) => entry as Record<string, unknown>)
      .find((entry) => entry['key'] === 'provider:prv_a');
    if (request === undefined) throw new Error('the provider key was never requested');
    expect(request).toMatchObject({ type: 'secret.get', key: 'provider:prv_a' });
    port.reply({ id: request['id'], type: 'secret.result', ok: true, value: 'sk-from-main' });
    await expect(pending).resolves.toBe('sk-from-main');
  });

  it('fails an orphaned running turn during startup recovery', async () => {
    env = createTempEnv();
    const dbFile = join(env.root, 'server.db');
    seedOrphan(dbFile);

    running = await startServer({ dbFile, writeServerJson: false });

    expect(running.repos.turns.get('turn_a')).toMatchObject({ status: 'failed' });
    expect(running.repos.threads.get('thr_a')?.status).toBe('failed');
    const rows = running.repos.events.since('thr_a', 0, 10);
    expect(rows.map((row) => row.type)).toEqual(['error', 'turn.finished']);
    expect(rows[1]?.payload).toEqual({
      type: 'turn.finished',
      turnId: 'turn_a',
      reason: 'error',
    });
  });

  it('answers remote.tunnel with the tunnel state and never issues a code before it is ready', async () => {
    env = createTempEnv();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
      tunnelClientFactory: async () => {
        throw new Error('no tunnel is expected while remote access is off');
      },
    });

    const status = await dispatch(running.handlers, {
      id: 'tunnel-off',
      method: 'remote.tunnel',
      params: {},
    });
    expect(status.ok).toBe(true);
    expect(status.ok && status.result).toEqual({ state: 'off' });

    // /pair/create with tunnel: true before any tunnel exists says so.
    const create = await fetch(`http://127.0.0.1:${running.port}/pair/create`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${running.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tunnel: true }),
    });
    expect(create.status).toBe(400);
    expect(await create.json()).toMatchObject({ error: 'remote-disabled' });
  });

  it('starts the tunnel from a saved consent and stops it when remote access turns off', async () => {
    env = createTempEnv();
    const connections: Array<{ closed: Promise<void>; close(): Promise<void> }> = [];
    const connectedRoutes: string[] = [];
    let connectCount = 0;
    const port = await freePort();
    running = await startServer({
      dbFile: join(env.root, 'server.db'),
      writeServerJson: false,
      remoteOverrides: { enabled: true, bindHost: '127.0.0.1', port },
      tunnelClientFactory: async () => ({
        ensure: async () => ({ hostname: 'a1b2c3d4.opentunnel.xyz' }),
        connect: async (input) => {
          connectCount += 1;
          connectedRoutes.push(...Object.keys(input.routes));
          let settle: (() => void) | undefined;
          const closed = new Promise<void>((resolve) => {
            settle = resolve;
          });
          const connection = {
            closed,
            close: async () => {
              settle?.();
            },
          };
          connections.push(connection);
          return {
            tunnel: { hostname: 'a1b2c3d4.opentunnel.xyz' },
            closed,
            close: connection.close,
          };
        },
        dispose: async () => undefined,
      }),
    });

    const response = await dispatch(running.handlers, {
      id: 'consent',
      method: 'settings.set',
      params: { patch: { remote: { ...running.remote, tunnelConsent: true } } },
    });
    expect(response.ok).toBe(true);
    const server = running;

    // The subscriber starts the tunnel; the status settles on ready with the URL.
    await vi.waitFor(async () => {
      const status = await dispatch(server.handlers, {
        id: 'tunnel-ready',
        method: 'remote.tunnel',
        params: {},
      });
      expect(status.ok && (status.result as { state?: string }).state).toBe('ready');
    });
    const ready = await dispatch(running.handlers, {
      id: 'tunnel-ready-2',
      method: 'remote.tunnel',
      params: {},
    });
    const readyResult = ready.ok ? (ready.result as { url?: string }) : undefined;
    // The server generated the route label, 8 lowercase hex characters, and the URL
    // names the relay hostname the fake client reported.
    expect(readyResult?.url ?? '').toMatch(/^https:\/\/[0-9a-f]{8}\.a1b2c3d4\.opentunnel\.xyz$/);
    expect(connectedRoutes).toHaveLength(1);
    expect(connectedRoutes[0]).toMatch(/^[0-9a-f]{8}$/);
    expect(connectCount).toBe(1);

    // A reconfigure echo while running does not reconnect.
    await dispatch(running.handlers, {
      id: 'echo',
      method: 'settings.set',
      params: { patch: { remote: { ...running.remote } } },
    });
    expect(connectCount).toBe(1);

    // Turning remote access off stops the tunnel and reports off.
    const disable = await dispatch(running.handlers, {
      id: 'disable',
      method: 'settings.set',
      params: { patch: { remote: { ...running.remote, enabled: false } } },
    });
    expect(disable.ok).toBe(true);
    await vi.waitFor(async () => {
      const after = await dispatch(server.handlers, {
        id: 'tunnel-off',
        method: 'remote.tunnel',
        params: {},
      });
      expect(after.ok && after.result).toEqual({ state: 'off' });
    });
  });

  it('starts the tunnel on boot when a consent is persisted', async () => {
    env = createTempEnv();
    const dbFile = join(env.root, 'server.db');
    const seed = openDb(dbFile);
    migrate(seed);
    const repos = createRepos(seed);
    repos.settings.patch({
      remote: { ...DEFAULT_REMOTE_SETTINGS, enabled: true, tunnelConsent: true },
    });
    closeDb(seed);

    let connected = false;
    running = await startServer({
      dbFile,
      writeServerJson: false,
      remoteOverrides: { enabled: true, bindHost: '127.0.0.1', port: await freePort() },
      tunnelClientFactory: async () => ({
        ensure: async () => ({ hostname: 'boot.opentunnel.xyz' }),
        connect: async () => {
          connected = true;
          const closed = Promise.withResolvers<void>();
          return {
            tunnel: { hostname: 'boot.opentunnel.xyz' },
            closed: closed.promise,
            close: async () => {
              closed.resolve();
            },
          };
        },
        dispose: async () => undefined,
      }),
    });

    await vi.waitFor(() => expect(connected).toBe(true));
    const status = await dispatch(running.handlers, {
      id: 'boot-tunnel',
      method: 'remote.tunnel',
      params: {},
    });
    const bootResult = status.ok ? (status.result as { url?: string }) : undefined;
    expect(bootResult?.url ?? '').toMatch(/^https:\/\/[0-9a-f]{8}\.boot\.opentunnel\.xyz$/);
  });
});

describe('remote warning replay ring', () => {
  it('drops resolved listener warnings and keeps unrelated ones', () => {
    const events = [
      { kind: 'event', type: 'server.warning', payload: { code: 'remote-bind-failed', message: 'a' } },
      { kind: 'event', type: 'server.warning', payload: { code: 'remote-reconfigure-failed', message: 'b' } },
      { kind: 'event', type: 'server.warning', payload: { code: 'remote-firewall-hint', message: 'c' } },
      { kind: 'event', type: 'server.warning', payload: { code: 'other', message: 'd' } },
      { kind: 'event', type: 'server.warning', payload: { message: 'no code' } },
    ] as ServerEvent[];

    pruneResolvedRemoteWarnings(events);

    expect(
      events.map((event) => (event.type === 'server.warning' ? event.payload.code : null)),
    ).toEqual(['other', undefined]);
  });
});
