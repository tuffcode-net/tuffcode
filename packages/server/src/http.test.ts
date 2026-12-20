import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_REMOTE_SETTINGS,
  PairClaimResultSchema,
  PairCreateResultSchema,
  REMOTE_SESSION_COOKIE,
  RemoteSessionListSchema,
  RemoteSessionViewSchema,
  type RemoteSettings,
} from '@tuffcode/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createPairingStore,
  createSessionAuth,
  ensureToken,
  hashSecret,
  type PairingStore,
  type SessionAuth,
} from './auth.js';
import { migrate, openDb } from './db/index.js';
import { createRepos, type Repos } from './db/repos/index.js';
import {
  buildContentSecurityPolicy,
  createHttpServer,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackAddress,
  isLoopbackHost,
} from './http.js';
import {
  remoteAddressKey,
  remoteTransportAllowsCookie,
  resolvePairingBase,
} from './remote-policy.js';
import { createRemoteSockets, type RemoteSockets } from './remote-sockets.js';
import { createTempEnv, type TempEnv } from './test-support.js';

const START = Date.parse('2026-01-01T00:00:00.000Z');

/** A non-internal IPv4 address of this machine, or undefined when it has none. */
function lanAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return undefined;
}

interface Harness {
  server: Server;
  port: number;
  token: string;
  repos: Repos;
  pairing: PairingStore;
  sessions: SessionAuth;
  setRemote(next: Partial<RemoteSettings>): void;
  sockets: RemoteSockets;
  db: DatabaseSync;
  env: TempEnv;
  webRoot: string;
  /** The dedicated tunnel target listener when the harness started one. */
  tunnelPort?: number;
  setTunnelUrl(url: string | undefined): void;
  tunnelUrl(): string | undefined;
  now(): number;
  advance(ms: number): void;
  url(path: string): string;
  close(): Promise<void>;
}

function writeWebRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'tuffcode-web-'));
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(
    join(root, 'index.html'),
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'" />' +
      '<link rel="manifest" href="./manifest.webmanifest" />' +
      '<script type="module" src="./assets/app.js"></script>' +
      '</head><body><div id="root"></div></body></html>',
  );
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log("tuffcode");');
  return root;
}

async function startHarness(
  options: {
    remote?: Partial<RemoteSettings>;
    withWebRoot?: boolean;
    listenHost?: string;
    allowSessionAuth?: boolean;
    withTunnel?: boolean;
  } = {},
): Promise<Harness> {
  const env = createTempEnv();
  const db = openDb(join(env.root, 'http.db'));
  migrate(db);
  const repos = createRepos(db);
  const token = ensureToken();
  let nowMs = START;
  const pairing = createPairingStore({ now: () => nowMs });
  const sessions = createSessionAuth(repos.remoteSessions);
  let remote: RemoteSettings = { ...DEFAULT_REMOTE_SETTINGS, ...options.remote };
  const webRoot = options.withWebRoot === false ? undefined : writeWebRoot();
  const sockets = createRemoteSockets();
  const TUNNEL_HOSTNAME = 'r1.a1b2c3d4.opentunnel.xyz';
  let tunnelUrl: string | undefined = `https://${TUNNEL_HOSTNAME}`;
  const server = createHttpServer({
    version: '9.9.9',
    startedAt: START,
    webRoot,
    getRemote: () => remote,
    sessions: repos.remoteSessions,
    pairing,
    verifyToken: (candidate) => candidate === token,
    verifySession: sessions.verify,
    sockets,
    allowSessionAuth: options.allowSessionAuth ?? true,
    getTunnelUrl: () => tunnelUrl,
  });
  await new Promise<void>((resolve) => {
    server.listen(0, options.listenHost ?? '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const port = (address as AddressInfo).port;

  let tunnelServer: Server | undefined;
  let tunnelPort: number | undefined;
  if (options.withTunnel === true) {
    tunnelServer = createHttpServer({
      version: '9.9.9',
      startedAt: START,
      webRoot,
      getRemote: () => remote,
      sessions: repos.remoteSessions,
      pairing,
      verifyToken: (candidate) => candidate === token,
      verifySession: sessions.verify,
      sockets,
      allowSessionAuth: true,
      tunnelled: true,
      getTunnelHostname: () => TUNNEL_HOSTNAME,
      getTunnelUrl: () => tunnelUrl,
    });
    await new Promise<void>((resolve) => {
      tunnelServer?.listen(0, '127.0.0.1', () => resolve());
    });
    const tunnelAddress = tunnelServer.address();
    if (tunnelAddress === null || typeof tunnelAddress === 'string') throw new Error('no port');
    tunnelPort = (tunnelAddress as AddressInfo).port;
  }

  return {
    server,
    port,
    token,
    repos,
    pairing,
    sessions,
    setRemote: (next) => {
      remote = { ...remote, ...next };
    },
    sockets,
    db,
    env,
    webRoot: webRoot ?? '',
    tunnelPort,
    setTunnelUrl: (url) => {
      tunnelUrl = url;
    },
    tunnelUrl: () => tunnelUrl,
    now: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
    },
    url: (path) => `http://127.0.0.1:${port}${path}`,
    close: async () => {
      if (tunnelServer !== undefined) {
        tunnelServer.closeAllConnections();
        await new Promise<void>((resolve) => {
          tunnelServer?.close(() => resolve());
        });
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      db.close();
      env.dispose();
      if (webRoot !== undefined) rmSync(webRoot, { recursive: true, force: true });
    },
  };
}

function requestWithHost(port: number, path: string, host: string): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const request = httpRequest(
    { host: '127.0.0.1', port, path, method: 'GET', headers: { host } },
    (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    },
  );
  request.on('error', reject);
  request.end();
  return promise;
}

/** Raw GET with a Host header, so the CSP a proxied page carries can be read. */
function getWithHost(port: number, path: string, host: string): Promise<RawResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<RawResponse>();
  const request = httpRequest(
    { host: '127.0.0.1', port, path, method: 'GET', headers: { host } },
    (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    },
  );
  request.on('error', reject);
  request.end();
  return promise;
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Raw POST so a test can set Host, Origin and the forwarded scheme as a proxy would. */
function postJson(
  port: number,
  path: string,
  payload: unknown,
  headers: Record<string, string>,
): Promise<RawResponse> {
  const body = JSON.stringify(payload);
  const { promise, resolve, reject } = Promise.withResolvers<RawResponse>();
  const request = httpRequest(
    {
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...headers,
      },
    },
    (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    },
  );
  request.on('error', reject);
  request.end(body);
  return promise;
}

function cookieToken(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  const match = new RegExp(`${REMOTE_SESSION_COOKIE}=([0-9a-f]{64})`).exec(header);
  if (match?.[1] === undefined) throw new Error(`no session cookie in ${header}`);
  return match[1];
}

/** Same as cookieToken for the raw shape `postJson` resolves. */
function cookieFromRaw(headers: IncomingHttpHeaders): string {
  const header = (headers['set-cookie'] ?? []).join('; ');
  const match = new RegExp(`${REMOTE_SESSION_COOKIE}=([0-9a-f]{64})`).exec(header);
  if (match?.[1] === undefined) throw new Error(`no session cookie in ${header}`);
  return match[1];
}

const PAIRING_REMOTE: Partial<RemoteSettings> = {
  enabled: true,
  publicUrl: 'http://192.168.1.20:4310',
};

async function createCode(harness: Harness): Promise<string> {
  const response = await fetch(harness.url('/pair/create'), {
    method: 'POST',
    headers: { authorization: `Bearer ${harness.token}` },
  });
  expect(response.status).toBe(201);
  const body = PairCreateResultSchema.parse(await response.json());
  expect(body.url).toContain(`/pair?code=${body.code}`);
  expect(body.expiresAt).toBe(new Date(START + 5 * 60 * 1000).toISOString());
  return body.code;
}

async function claim(
  harness: Harness,
  code: string,
  deviceName = 'Pixel 9',
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(harness.url('/pair/claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ code, deviceName }),
  });
}

describe('http surface', () => {
  let harness: Harness | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('serves health and 404s an unknown asset', async () => {
    harness = await startHarness();
    const health = await fetch(harness.url('/health'));
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    const body = z
      .object({
        ok: z.literal(true),
        version: z.string(),
        pid: z.number(),
        uptimeMs: z.number(),
      })
      .parse(await health.json());
    expect(body.ok).toBe(true);
    expect(body.version).toBe('9.9.9');
    expect(body.pid).toBe(process.pid);
    expect(typeof body.uptimeMs).toBe('number');

    const missing = await fetch(harness.url('/assets/missing.js'));
    expect(missing.status).toBe(404);

    const wrongMethod = await fetch(harness.url('/health'), { method: 'POST' });
    expect(wrongMethod.status).toBe(404);
  });

  it('serves a static asset and the SPA fallback with a request-origin CSP', async () => {
    harness = await startHarness();
    const asset = await fetch(harness.url('/assets/app.js'));
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await asset.text()).toContain('tuffcode');

    const shell = await fetch(harness.url('/'));
    expect(shell.status).toBe(200);
    expect(shell.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(shell.headers.get('cache-control')).toBe('no-store');
    const csp = shell.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`ws://127.0.0.1:${harness.port}`);
    expect(csp).toContain(`http://127.0.0.1:${harness.port}`);
    const html = await shell.text();
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain(`ws://127.0.0.1:${harness.port}`);
    // The desktop build writes relative URLs for file://; a served deep link must not
    // resolve them against its own path or the module 404s and the page stays empty.
    expect(html).toContain('src="/assets/app.js"');
    expect(html).toContain('href="/manifest.webmanifest"');
    expect(html).not.toContain('./assets/');

    const route = await fetch(harness.url('/project/prj_1/thread/thr_123'));
    expect(route.status).toBe(200);
    const routeHtml = await route.text();
    expect(routeHtml).toContain('<div id="root"></div>');
    expect(routeHtml).toContain('src="/assets/app.js"');
    expect(routeHtml).not.toContain('./assets/');
  });

  it('refuses a path that escapes the web root', async () => {
    harness = await startHarness();
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: harness?.port ?? 0,
          path: '/..%2f..%2fpackage.json',
          method: 'GET',
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(404);
  });

  it('rejects a non-loopback Host header when remote access is off', async () => {
    harness = await startHarness();
    expect(await requestWithHost(harness.port, '/health', 'evil.example')).toBe(403);
    expect(await requestWithHost(harness.port, '/health', 'localhost:1234')).toBe(200);
  });

  it('accepts a LAN Host header when remote access is on and bound to a wildcard', async () => {
    harness = await startHarness({
      remote: { enabled: true, bindHost: '0.0.0.0', allowedOrigins: [] },
    });
    expect(await requestWithHost(harness.port, '/health', '192.168.1.20:4310')).toBe(200);
    expect(await requestWithHost(harness.port, '/health', 'rebind.example:4310')).toBe(403);
  });

  it('pairs once and stores only a hashed session', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const code = await createCode(harness);

    const wrong = await claim(harness, 'AAAAAAAA');
    expect(wrong.status).toBe(401);

    const first = await claim(harness, code.toLowerCase());
    expect(first.status).toBe(201);
    const setCookie = first.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).not.toContain('Secure');
    expect(setCookie).toContain('SameSite=Strict');
    const token = cookieToken(first);
    const rawClaim = (await first.json()) as unknown;
    const claimed = PairClaimResultSchema.parse(rawClaim);
    expect(claimed.session.deviceName).toBe('Pixel 9');
    // The id names the server, not the session, and stays stable across pairings.
    const deviceId = harness.repos.remoteSessions.ensureDeviceId();
    expect(claimed.deviceId).toBe(deviceId);
    // An older client that only knows `session` still parses the added field.
    const legacy = z.object({ session: RemoteSessionViewSchema }).parse(rawClaim);
    expect(legacy.session.deviceName).toBe('Pixel 9');

    const stored = harness.repos.remoteSessions.list();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.deviceName).toBe('Pixel 9');
    expect(harness.sessions.verify(token)?.deviceName).toBe('Pixel 9');
    expect(harness.sessions.verify(`${token}0`)).toBeUndefined();

    const secure = await claim(harness, await createCode(harness), 'Phone', {
      'x-forwarded-proto': 'https',
    });
    expect(secure.status).toBe(201);
    expect(secure.headers.get('set-cookie') ?? '').toContain('Secure');

    const reused = await claim(harness, code);
    expect(reused.status).toBe(401);
  });

  it('rejects an expired pairing code', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const code = await createCode(harness);
    harness.advance(5 * 60 * 1000 + 1);
    expect((await claim(harness, code)).status).toBe(401);
  });

  it('rate limits pairing create and claim', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    for (let index = 0; index < 20; index += 1) await createCode(harness);
    const limited = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(limited.status).toBe(429);

    let lastStatus = 0;
    for (let index = 0; index < 11; index += 1) {
      lastStatus = (await claim(harness, 'AAAAAAAA')).status;
    }
    expect(lastStatus).toBe(429);
  });

  it('rejects a foreign Origin on claim and accepts an allowed one', async () => {
    harness = await startHarness({
      remote: { ...PAIRING_REMOTE, bindHost: '0.0.0.0' },
    });
    const code = await createCode(harness);
    const foreign = await fetch(harness.url('/pair/claim'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ code, deviceName: 'Evil' }),
    });
    expect(foreign.status).toBe(403);

    const allowed = await startHarness({
      remote: {
        ...PAIRING_REMOTE,
        bindHost: '0.0.0.0',
        allowedOrigins: ['http://app.example'],
      },
    });
    try {
      const allowedCode = await createCode(allowed);
      const response = await fetch(allowed.url('/pair/claim'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://app.example' },
        body: JSON.stringify({ code: allowedCode, deviceName: 'Web' }),
      });
      expect(response.status).toBe(201);
    } finally {
      await allowed.close();
    }
  });

  it('accepts an HTTPS front that names the public host, including a rewritten loopback Host', async () => {
    // The point of the fix: no allowedOrigins entry is needed for the public address.
    harness = await startHarness({
      remote: {
        enabled: true,
        bindHost: '127.0.0.1',
        publicUrl: 'https://box.ts.net',
        allowedOrigins: [],
      },
    });

    const proxied = await postJson(
      harness.port,
      '/pair/claim',
      { code: await createCode(harness), deviceName: 'Phone' },
      {
        host: 'box.ts.net',
        origin: 'https://box.ts.net',
        'x-forwarded-proto': 'https',
      },
    );
    expect(proxied.status).toBe(201);
    expect((proxied.headers['set-cookie'] ?? []).join('; ')).toContain('Secure');

    // Tailscale Serve and Caddy may keep Host as the public name; a local proxy may
    // rewrite it to the loopback listener. Both have to reach the same decision.
    const rewritten = await postJson(
      harness.port,
      '/pair/claim',
      { code: await createCode(harness), deviceName: 'Phone' },
      {
        host: `127.0.0.1:${harness.port}`,
        origin: 'https://box.ts.net',
        'x-forwarded-proto': 'https',
      },
    );
    expect(rewritten.status).toBe(201);
    expect((rewritten.headers['set-cookie'] ?? []).join('; ')).toContain('Secure');

    const foreign = await postJson(
      harness.port,
      '/pair/claim',
      { code: await createCode(harness), deviceName: 'Evil' },
      {
        host: 'box.ts.net',
        origin: 'https://evil.example',
        'x-forwarded-proto': 'https',
      },
    );
    expect(foreign.status).toBe(403);
  });

  it('recognises the public host in the host and origin policies', () => {
    const remote: RemoteSettings = {
      ...DEFAULT_REMOTE_SETTINGS,
      enabled: true,
      bindHost: '127.0.0.1',
      publicUrl: 'https://box.ts.net',
    };
    expect(isAllowedHost('box.ts.net', remote)).toBe(true);
    expect(isAllowedHost('box.ts.net:443', remote)).toBe(true);
    expect(isAllowedHost('evil.example', remote)).toBe(false);

    expect(isAllowedOrigin('https://box.ts.net', 'box.ts.net', remote, 'https')).toBe(true);
    expect(isAllowedOrigin('https://box.ts.net', '127.0.0.1:4310', remote, 'https')).toBe(true);
    // The configured public origin is trusted even when a proxy rewrites Host, so the
    // WebSocket path, which has no forwarded scheme to pass, agrees with the HTTP one.
    expect(isAllowedOrigin('https://box.ts.net', '127.0.0.1:4310', remote)).toBe(true);
    expect(isAllowedOrigin('https://evil.example', 'box.ts.net', remote, 'https')).toBe(false);
    // Without a public address a loopback Host cannot stand in for the public name.
    expect(
      isAllowedOrigin('https://box.ts.net', '127.0.0.1:4310', { ...remote, publicUrl: '' }),
    ).toBe(false);

    // The scheme comes from the request, so an https origin matches an https request
    // even when the public address names a different host. The same origin over plain
    // http does not match, and the plain http behaviour above is unchanged.
    const otherPublic = { ...remote, publicUrl: 'https://phone.example' };
    expect(isAllowedOrigin('https://box.ts.net', 'box.ts.net', otherPublic, 'https')).toBe(true);
    expect(isAllowedOrigin('https://box.ts.net', 'box.ts.net', otherPublic, 'http')).toBe(false);
    expect(isAllowedOrigin('http://box.ts.net', 'box.ts.net', otherPublic, 'http')).toBe(true);
  });

  it('revokes one session and all sessions with the bearer token', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const firstCode = await createCode(harness);
    const firstResponse = await claim(harness, firstCode, 'Phone');
    const firstToken = cookieToken(firstResponse);
    const firstId = PairClaimResultSchema.parse(await firstResponse.json()).session.id;
    const secondCode = await createCode(harness);
    const secondResponse = await claim(harness, secondCode, 'Tablet');
    const secondToken = cookieToken(secondResponse);

    const listed = await fetch(harness.url('/remote/sessions'), {
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(listed.status).toBe(200);
    const sessions = RemoteSessionListSchema.parse(await listed.json());
    expect(sessions.sessions).toHaveLength(2);

    const revokeOne = await fetch(harness.url('/remote/sessions/revoke'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${harness.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: firstId }),
    });
    expect(revokeOne.status).toBe(200);
    expect(await revokeOne.json()).toEqual({ revoked: 1 });
    expect(harness.sessions.verify(firstToken)).toBeUndefined();
    expect(harness.sessions.verify(secondToken)?.deviceName).toBe('Tablet');

    const revokeAll = await fetch(harness.url('/remote/sessions/revoke'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${harness.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ all: true }),
    });
    expect(await revokeAll.json()).toEqual({ revoked: 1 });
    expect(harness.sessions.verify(secondToken)).toBeUndefined();

    const unauthorized = await fetch(harness.url('/remote/sessions'));
    expect(unauthorized.status).toBe(401);
  });

  it('classifies loopback addresses, hosts and origins', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.4.5.6')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('10.0.0.5')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);

    expect(isLoopbackHost(undefined)).toBe(true);
    expect(isLoopbackHost('127.0.0.1:5000')).toBe(true);
    expect(isLoopbackHost('localhost:5000')).toBe(true);
    expect(isLoopbackHost('[::1]:5000')).toBe(true);
    expect(isLoopbackHost('192.168.1.5:5000')).toBe(false);
    expect(isLoopbackHost('tuffcode.example')).toBe(false);

    const loopbackOnly = DEFAULT_REMOTE_SETTINGS;
    expect(isAllowedHost('192.168.1.5:4310', loopbackOnly)).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:4310', '127.0.0.1:4310', loopbackOnly)).toBe(true);
    expect(isAllowedOrigin('http://evil.example', '127.0.0.1:4310', loopbackOnly)).toBe(false);
    expect(isAllowedOrigin(undefined, '127.0.0.1:4310', loopbackOnly)).toBe(true);

    const lan = { ...loopbackOnly, enabled: true, bindHost: '192.168.1.20' };
    expect(isAllowedHost('192.168.1.20:4310', lan)).toBe(true);
    expect(isAllowedOrigin('http://192.168.1.20:4310', '192.168.1.20:4310', lan)).toBe(true);
    expect(isAllowedOrigin('http://evil.example', '192.168.1.20:4310', lan)).toBe(false);
    expect(
      isAllowedOrigin('http://app.example', '192.168.1.20:4310', {
        ...lan,
        allowedOrigins: ['http://app.example/'],
      }),
    ).toBe(true);
  });

  it('accepts exactly the host it publishes for pairing', () => {
    const remote: RemoteSettings = {
      ...DEFAULT_REMOTE_SETTINGS,
      enabled: true,
      bindHost: '127.0.0.1',
      publicUrl: 'https://phone.example.ts.net',
      allowedOrigins: [],
    };
    expect(isAllowedHost('phone.example.ts.net', remote)).toBe(true);
    expect(isAllowedHost('PHONE.Example.TS.net', remote)).toBe(true);
    expect(isAllowedHost('phone.example.ts.net:443', remote)).toBe(true);
    expect(isAllowedHost('other.example.ts.net', remote)).toBe(false);
    expect(isAllowedHost('evil-phone.example.ts.net', remote)).toBe(false);

    expect(isAllowedOrigin('https://phone.example.ts.net', 'phone.example.ts.net', remote)).toBe(
      true,
    );
    expect(isAllowedOrigin('https://PHONE.example.ts.net', 'phone.example.ts.net', remote)).toBe(
      true,
    );
    expect(isAllowedOrigin('https://other.example.ts.net', 'phone.example.ts.net', remote)).toBe(
      false,
    );
    expect(
      isAllowedOrigin('https://evil-phone.example.ts.net', 'phone.example.ts.net', remote),
    ).toBe(false);

    const ported: RemoteSettings = { ...remote, publicUrl: 'https://phone.example.ts.net:8443' };
    expect(isAllowedHost('phone.example.ts.net:8443', ported)).toBe(true);
    expect(isAllowedHost('phone.example.ts.net', ported)).toBe(false);

    const bound: RemoteSettings = { ...remote, publicUrl: '', bindHost: '192.168.1.20' };
    expect(isAllowedHost('192.168.1.20:4310', bound)).toBe(true);
    expect(isAllowedHost('192.168.1.21:4310', bound)).toBe(false);
  });

  it('serves the page on the published pairing host and follows a settings change', async () => {
    harness = await startHarness({
      remote: { enabled: true, bindHost: '127.0.0.1', publicUrl: '', allowedOrigins: [] },
    });
    expect(await requestWithHost(harness.port, '/', 'phone.example.ts.net')).toBe(403);

    harness.setRemote({ publicUrl: 'https://phone.example.ts.net' });
    expect(await requestWithHost(harness.port, '/', 'phone.example.ts.net')).toBe(200);
    expect(await requestWithHost(harness.port, '/', 'evil-phone.example.ts.net')).toBe(403);

    const claimed = await claim(harness, await createCode(harness), 'Phone', {
      origin: 'https://phone.example.ts.net',
    });
    expect(claimed.status).toBe(201);
    const foreign = await claim(harness, await createCode(harness), 'Phone', {
      origin: 'https://evil-phone.example.ts.net',
    });
    expect(foreign.status).toBe(403);

    harness.setRemote({ publicUrl: 'https://other.example.ts.net' });
    expect(await requestWithHost(harness.port, '/', 'phone.example.ts.net')).toBe(403);
    expect(await requestWithHost(harness.port, '/', 'other.example.ts.net')).toBe(200);
  });

  it('builds a CSP that names the websocket origin', () => {
    const csp = buildContentSecurityPolicy('http://192.168.1.20:4310');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).toContain('connect-src \'self\' ws://192.168.1.20:4310 http://192.168.1.20:4310');
    expect(csp).toContain("object-src 'none'");
    expect(buildContentSecurityPolicy(undefined)).not.toContain('ws://');
  });

  it('refuses a pairing link a phone could not open, and builds one when it can', async () => {
    harness = await startHarness();
    const disabled = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(disabled.status).toBe(400);
    expect(await disabled.json()).toMatchObject({ error: 'remote-disabled' });

    const loopbackOnly = await startHarness({
      remote: { enabled: true, bindHost: '127.0.0.1', publicUrl: '' },
    });
    try {
      const response = await fetch(loopbackOnly.url('/pair/create'), {
        method: 'POST',
        headers: { authorization: `Bearer ${loopbackOnly.token}` },
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error?: string; message?: string };
      expect(body.error).toBe('loopback-bind');
      expect(body.message ?? '').toContain('"Bind address"');
      expect(body.message ?? '').toContain('"Address phones use"');
    } finally {
      await loopbackOnly.close();
    }

    const bound = await startHarness({
      remote: { enabled: true, bindHost: '192.168.1.20', publicUrl: '' },
    });
    try {
      const response = await fetch(bound.url('/pair/create'), {
        method: 'POST',
        headers: { authorization: `Bearer ${bound.token}` },
      });
      // The link would be plain HTTP to a LAN peer, which the claim endpoint refuses.
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error?: string; message?: string };
      expect(body.error).toBe('insecure-transport');
      expect(body.message ?? '').toContain('"Allow plain HTTP on a network address"');
    } finally {
      await bound.close();
    }

    const allowed = await startHarness({
      remote: { enabled: true, bindHost: '192.168.1.20', publicUrl: '', allowInsecureLan: true },
    });
    try {
      const response = await fetch(allowed.url('/pair/create'), {
        method: 'POST',
        headers: { authorization: `Bearer ${allowed.token}` },
      });
      expect(response.status).toBe(201);
      const created = PairCreateResultSchema.parse(await response.json());
      expect(created.url.startsWith('http://192.168.1.20:4310/pair?code=')).toBe(true);
    } finally {
      await allowed.close();
    }
  });

  it('reports which paired devices are connected right now', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const claimed = await claim(harness, await createCode(harness), 'Phone');
    const sessionId = PairClaimResultSchema.parse(await claimed.json()).session.id;
    const terminated: string[] = [];
    harness.sockets.register({
      client: { terminate: () => terminated.push('cut') } as never,
      principal: 'remote',
      sessionId,
      sessionToken: cookieToken(claimed),
    });

    const listed = RemoteSessionListSchema.parse(
      await (
        await fetch(harness.url('/remote/sessions'), {
          headers: { authorization: `Bearer ${harness.token}` },
        })
      ).json(),
    );
    expect(listed.sessions[0]?.connected).toBe(true);

    const revoked = await fetch(harness.url('/remote/sessions/revoke'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${harness.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: sessionId }),
    });
    expect(await revoked.json()).toEqual({ revoked: 1 });
    // The row change alone would leave the device driving the desktop, so the socket
    // is cut in the same request and the list stops calling it connected.
    expect(terminated).toEqual(['cut']);
    const after = RemoteSessionListSchema.parse(
      await (
        await fetch(harness.url('/remote/sessions'), {
          headers: { authorization: `Bearer ${harness.token}` },
        })
      ).json(),
    );
    expect(after.sessions[0]?.connected).toBe(false);
  });

  it('keeps the home directory out of the bootstrap payload', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const claimed = await claim(harness, await createCode(harness), 'Phone');
    const claimedBody = PairClaimResultSchema.parse(await claimed.json());
    const cookie = `${REMOTE_SESSION_COOKIE}=${cookieToken(claimed)}`;
    const bootstrap = await fetch(harness.url('/bootstrap'), { headers: { cookie } });
    expect(bootstrap.status).toBe(200);
    const body = (await bootstrap.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('home');
    expect(body['remote']).toBe(true);
    expect(body['deviceName']).toBe('Phone');
    expect(body['wsPath']).toBe('/ws');
    // Bootstrap and the claim name the same server, and it is not the session id.
    expect(body['deviceId']).toBe(harness.repos.remoteSessions.ensureDeviceId());
    expect(body['deviceId']).toBe(claimedBody.deviceId);
    expect(body['deviceId']).not.toBe(claimedBody.session.id);

    const anonymous = await fetch(harness.url('/bootstrap'));
    expect(anonymous.status).toBe(401);
  });

  it('reports session auth unsupported on a listener that never accepts a session', async () => {
    harness = await startHarness({ allowSessionAuth: false });
    const response = await fetch(harness.url('/bootstrap'), {
      headers: { cookie: `${REMOTE_SESSION_COOKIE}=${'a'.repeat(64)}` },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'session-auth-unsupported' });
  });

  it('refuses the session cookie on plain HTTP to a non-loopback peer unless allowed', async () => {
    const lan = lanAddress();
    if (lan === undefined) return;
    harness = await startHarness({
      remote: { ...PAIRING_REMOTE, bindHost: '0.0.0.0', publicUrl: `http://${lan}:4310` },
      listenHost: '0.0.0.0',
    });
    const code = await createCode(harness);
    const url = `http://${lan}:${harness.port}/pair/claim`;
    const refused = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'LAN phone' }),
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'insecure-transport' });

    const allowed = await startHarness({
      remote: {
        ...PAIRING_REMOTE,
        bindHost: '0.0.0.0',
        publicUrl: `http://${lan}:4310`,
        allowInsecureLan: true,
      },
      listenHost: '0.0.0.0',
    });
    try {
      const allowedCode = await createCode(allowed);
      const claimed = await fetch(`http://${lan}:${allowed.port}/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: allowedCode, deviceName: 'LAN phone' }),
      });
      expect(claimed.status).toBe(201);
      const setCookie = claimed.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('HttpOnly');
      // Plain HTTP cannot carry a Secure cookie, so the explicit opt-in is the only
      // way this works, and the settings wording says the traffic is readable.
      expect(setCookie).not.toContain('Secure');
    } finally {
      await allowed.close();
    }
  });

  it('applies the transport, link and limiter decisions to spoofable inputs', () => {
    const remote = { ...DEFAULT_REMOTE_SETTINGS, enabled: true, publicUrl: 'https://box.ts.net' };
    expect(remoteTransportAllowsCookie(true, false, remote)).toBe(true);
    expect(remoteTransportAllowsCookie(false, true, remote)).toBe(true);
    expect(remoteTransportAllowsCookie(false, false, remote)).toBe(false);
    expect(
      remoteTransportAllowsCookie(false, false, { ...remote, allowInsecureLan: true }),
    ).toBe(true);

    expect(resolvePairingBase(remote, undefined, {}).url).toBe('https://box.ts.net');
    expect(
      resolvePairingBase({ ...remote, publicUrl: '' }, 'https://proxy.example', {}).url,
    ).toBe('https://proxy.example');
    expect(resolvePairingBase({ ...remote, publicUrl: '' }, 'http://127.0.0.1:9', {}).error?.code).toBe(
      'loopback-bind',
    );

    expect(remoteAddressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(remoteAddressKey('2001:db8:1:2:bbbb::9')).toBe('2001:db8:1:2::/64');
    expect(remoteAddressKey('192.168.1.20')).toBe('192.168.1.0/24');
    expect(remoteAddressKey('::ffff:192.168.1.21')).toBe('192.168.1.0/24');
  });

  it('hashes session tokens rather than storing them', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const code = await createCode(harness);
    const response = await claim(harness, code);
    const token = cookieToken(response);
    const row = harness.db.prepare('SELECT token_hash FROM remote_sessions').get();
    expect(row).toBeDefined();
    expect(row?.['token_hash']).toBe(hashSecret(token));
    expect(row?.['token_hash']).not.toBe(token);
  });

  it('refuses every bearer endpoint on the tunnelled listener, including a spoofed loopback Host', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE, withTunnel: true });
    const tunnelPort = harness.tunnelPort;
    if (tunnelPort === undefined) throw new Error('the tunnel listener did not start');

    // A tunnelled request has a loopback peer, so the loopback-spoof case is the real
    // one: even a valid bearer token with a loopback Host must gain nothing.
    const created = await postJson(tunnelPort, '/pair/create', {}, {
      host: `127.0.0.1:${tunnelPort}`,
      authorization: `Bearer ${harness.token}`,
    });
    expect(created.status).toBe(403);
    expect(JSON.parse(created.body)).toMatchObject({ error: 'forbidden' });

    const listed = await fetch(`http://127.0.0.1:${tunnelPort}/remote/sessions`, {
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(listed.status).toBe(403);

    const revoked = await postJson(tunnelPort, '/remote/sessions/revoke', { all: true }, {
      host: `127.0.0.1:${tunnelPort}`,
      authorization: `Bearer ${harness.token}`,
    });
    expect(revoked.status).toBe(403);

    // The same bearer token keeps working on the desktop listener.
    const desktop = await fetch(harness.url('/remote/sessions'), {
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(desktop.status).toBe(200);
  });

  it('answers pair create with the tunnel URL from the desktop listener', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE });
    const response = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tunnel: true }),
    });
    expect(response.status).toBe(201);
    const created = PairCreateResultSchema.parse(await response.json());
    expect(created.url.startsWith('https://r1.a1b2c3d4.opentunnel.xyz/pair?code=')).toBe(true);
    expect(created.url).toContain(`/pair?code=${created.code}`);

    // Before the tunnel is ready the URL is undefined, and the answer says so.
    harness.setTunnelUrl(undefined);
    const pending = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tunnel: true }),
    });
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({ error: 'tunnel-not-ready' });

    // An absent body still means the LAN base, today's path.
    const lan = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}` },
    });
    expect(lan.status).toBe(201);
    const lanResult = PairCreateResultSchema.parse(await lan.json());
    expect(lanResult.url.startsWith('http://192.168.1.20:4310/pair?code=')).toBe(true);

    // A malformed body is a 400, never a silent LAN fallback.
    const malformed = await fetch(harness.url('/pair/create'), {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tunnel: 'yes' }),
    });
    expect(malformed.status).toBe(400);
  });

  it('issues a Secure session cookie for a tunnel claim and refuses a foreign origin', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE, withTunnel: true });
    const tunnelPort = harness.tunnelPort;
    if (tunnelPort === undefined) throw new Error('the tunnel listener did not start');
    const origin = 'https://r1.a1b2c3d4.opentunnel.xyz';

    const claimed = await postJson(tunnelPort, '/pair/claim', {
      code: await createCode(harness),
      deviceName: 'Phone over tunnel',
    }, { host: 'r1.a1b2c3d4.opentunnel.xyz', origin });
    expect(claimed.status).toBe(201);
    expect((claimed.headers['set-cookie'] ?? []).join('; ')).toContain('Secure');
    expect((claimed.headers['set-cookie'] ?? []).join('; ')).toContain('HttpOnly');
    const claimedBody = PairClaimResultSchema.parse(JSON.parse(claimed.body));
    expect(claimedBody.session.deviceName).toBe('Phone over tunnel');
    expect(harness.sessions.verify(cookieFromRaw(claimed.headers))?.deviceName).toBe(
      'Phone over tunnel',
    );

    const foreign = await postJson(tunnelPort, '/pair/claim', {
      code: await createCode(harness),
      deviceName: 'Evil',
    }, { host: 'r1.a1b2c3d4.opentunnel.xyz', origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
  });

  it('serves the tunnel page with a CSP that names the wss tunnel origin', async () => {
    harness = await startHarness({ remote: PAIRING_REMOTE, withTunnel: true });
    const tunnelPort = harness.tunnelPort;
    if (tunnelPort === undefined) throw new Error('the tunnel listener did not start');

    const shell = await getWithHost(tunnelPort, '/', 'r1.a1b2c3d4.opentunnel.xyz');
    expect(shell.status).toBe(200);
    const csp = (shell.headers['content-security-policy'] ?? '').toString();
    expect(csp).toContain('wss://r1.a1b2c3d4.opentunnel.xyz');
    expect(csp).toContain('https://r1.a1b2c3d4.opentunnel.xyz');

    // A neighbour host is refused on the tunnel listener, as everywhere else.
    expect(
      await requestWithHost(tunnelPort, '/', 'evil-phone.example.ts.net'),
    ).toBe(403);
  });
});
