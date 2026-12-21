import { randomBytes } from 'node:crypto';
import type { RemoteSettings, RemoteTunnelStatus } from '@tuffcode/contracts';

/**
 * The narrow shape of `@opentunnel/client` this service needs. The promise entry
 * returns a client whose `tunnel.ensure` provisions the identity and whose
 * `tunnel.connect` attaches the bridge; tests inject a fake through
 * `TunnelClientFactory`, so nothing here reaches the real relay.
 */
export interface TunnelSdkClient {
  ensure(options?: { onProgress?: (stage: string) => void }): Promise<{ hostname: string }>;
  connect(input: { routes: Record<string, string> }): Promise<{
    tunnel: { hostname: string };
    closed: Promise<void>;
    close(): Promise<void>;
  }>;
  dispose(): Promise<void>;
}

export type TunnelClientFactory = () => Promise<TunnelSdkClient>;

/** The profile directory name under the opentunnel identity store. */
const TUNNEL_PROFILE = 'tuffcode';

/**
 * The real factory. It lazy-imports `@opentunnel/client` the same first-use way the
 * vendor adapters import their SDKs, so a session that never opens the tunnel never
 * parses the SDK or `effect`. The SDK reads `OPENTUNNEL_API` before defaulting to
 * https://opentunnel.xyz, and stores the identity under the XDG data home.
 */
export function sdkClientFactory(): TunnelClientFactory {
  return async () => {
    const { create } = await import('@opentunnel/client');
    const client = create();
    return {
      ensure: async (options) => {
        const identity = await client.tunnel.ensure({
          profile: TUNNEL_PROFILE,
          ...(options?.onProgress === undefined ? {} : { onProgress: options.onProgress }),
        });
        return identity;
      },
      connect: async (input) => {
        const connection = await client.tunnel.connect({
          profile: TUNNEL_PROFILE,
          routes: input.routes,
        });
        return {
          tunnel: connection.tunnel,
          closed: connection.closed,
          close: () => connection.close(),
        };
      },
      dispose: () => client.dispose(),
    };
  };
}

export interface RemoteTunnelDeps {
  /** Effective remote settings right now; the predicate reads them per call. */
  getRemote: () => RemoteSettings;
  /** Persists a freshly generated route label and emits `settings.updated`. */
  saveRoute: (route: string) => void;
  /**
   * Opens the dedicated tunnel target listener and returns the `host:port` target the
   * relay forwards to plus a close that mirrors the other listeners.
   */
  createListener: () => Promise<{ target: string; close(): Promise<void> }>;
  emitWarning: (payload: { message: string; code?: string }) => void;
  /** Test seam; defaults to the real lazy factory. */
  clientFactory?: TunnelClientFactory;
  /** Delay in milliseconds before connect attempt `attempt` (1 based). */
  retryDelay?: (attempt: number) => number;
  /** How long `ensure` may take before setup is reported timed out. */
  ensureTimeoutMs?: number;
  /** Cap on connect retries before the state settles on error. */
  maxConnectAttempts?: number;
}

const DEFAULT_RETRY_DELAY = (attempt: number): number =>
  Math.min(1_000 * 2 ** (attempt - 1), 30_000);
const DEFAULT_ENSURE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CONNECT_ATTEMPTS = 5;

type Phase = 'off' | 'connecting' | 'ready' | 'error';

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  return promise;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Network level failures, which mean the relay itself could not be reached. */
function isRelayUnreachable(message: string): boolean {
  return (
    message.includes('fetch failed') ||
    message.includes('Transport error') ||
    message.includes('ENOTFOUND') ||
    message.includes('ECONNREFUSED') ||
    message.includes('ECONNRESET') ||
    message.includes('EAI_AGAIN') ||
    message.includes('ETIMEDOUT') ||
    message.includes('getaddrinfo')
  );
}

function failureText(error: unknown): string {
  const message = messageOf(error);
  if (isRelayUnreachable(message)) {
    return (
      'The relay could not be reached. Check your connection and press Pair device again. ' +
      'Pairing on this network still works.'
    );
  }
  return (
    `Setting up the tunnel failed: ${message}. Press Pair device to try again; ` +
    'an interrupted setup resumes where it left off.'
  );
}

/**
 * Lifecycle of the opentunnel.xyz relay connection. The tunnel runs exactly while
 * `remote.enabled && remote.tunnelConsent`; `reconfigure` is the only entry the server
 * calls and is idempotent while the tunnel is starting or ready, so the `saveRoute`
 * settings echo cannot restart it.
 */
export function createRemoteTunnel(deps: RemoteTunnelDeps): {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconfigure(next: RemoteSettings): Promise<void>;
  status(): RemoteTunnelStatus;
  dispose(): Promise<void>;
  hostname(): string | undefined;
} {
  const retryDelay = deps.retryDelay ?? DEFAULT_RETRY_DELAY;
  const ensureTimeoutMs = deps.ensureTimeoutMs ?? DEFAULT_ENSURE_TIMEOUT_MS;
  const maxConnectAttempts = deps.maxConnectAttempts ?? DEFAULT_MAX_CONNECT_ATTEMPTS;

  let phase: Phase = 'off';
  let url: string | undefined;
  let errorMessage: string | undefined;
  let hostname: string | undefined;
  // The route label behind the current tunnel. The relay's identity hostname is the
  // apex, while a phone's Host header carries the full route form `<route>.<apex>`,
  // so the host policy must compare the route form.
  let routeName: string | undefined;
  let client: TunnelSdkClient | undefined;
  let connection: { closed: Promise<void>; close(): Promise<void> } | undefined;
  let listener: { target: string; close(): Promise<void> } | undefined;
  // Bumped on every start and stop, so a `closed` settling after an intentional stop
  // is never read as a failure of the current run.
  let generation = 0;
  let disposing = false;

  function setState(next: Phase, nextUrl?: string, nextError?: string): void {
    phase = next;
    url = nextUrl;
    errorMessage = nextError;
  }

  function routeLabel(): string {
    const stored = deps.getRemote().tunnelRoute;
    if (stored.length > 0) return stored;
    const route = randomBytes(4).toString('hex');
    deps.saveRoute(route);
    return route;
  }

  async function start(): Promise<void> {
    if (disposing || phase === 'connecting' || phase === 'ready') return;
    const remote = deps.getRemote();
    if (!(remote.enabled && remote.tunnelConsent)) return;
    const run = generation + 1;
    generation = run;
    setState('connecting');
    // A previous attempt that settled on error leaves its target listener behind;
    // a fresh setup opens its own.
    const stale = listener;
    if (stale !== undefined) await stale.close().catch(() => undefined);
    listener = undefined;
    try {
      listener = await deps.createListener();
      const route = routeLabel();
      const factory = deps.clientFactory ?? sdkClientFactory();
      client = await factory();
      const ensure = client.ensure();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                'Setting up remote access timed out. Press Pair device to resume; it continues where it left off.',
              ),
            ),
          ensureTimeoutMs,
        );
        timer.unref?.();
      });
      try {
        await Promise.race([ensure, timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (run !== generation) return;
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxConnectAttempts; attempt += 1) {
        try {
          const opened = await client.connect({ routes: { [route]: listener.target } });
          if (run !== generation) {
            await opened.close();
            return;
          }
          connection = opened;
          hostname = opened.tunnel.hostname;
          routeName = route;
          setState('ready', `https://${route}.${hostname}`);
          const failClosed = (): void => {
            if (run !== generation || phase !== 'ready') return;
            setState('error', undefined, 'The tunnel stopped unexpectedly.');
            deps.emitWarning({
              message:
                'The remote access tunnel stopped unexpectedly. Press Pair device to reconnect.',
              code: 'remote-tunnel-failed',
            });
          };
          void opened.closed.then(failClosed, failClosed);
          return;
        } catch (error) {
          lastError = error;
          if (run !== generation) return;
          if (attempt < maxConnectAttempts) await sleep(retryDelay(attempt));
          if (run !== generation) return;
        }
      }
      setState('error', undefined, failureText(lastError));
    } catch (error) {
      if (run !== generation) return;
      setState('error', undefined, messageOf(error).startsWith('Setting up')
        ? messageOf(error)
        : failureText(error));
    }
  }

  async function stop(): Promise<void> {
    generation += 1;
    setState('off');
    hostname = undefined;
    routeName = undefined;
    const opened = connection;
    connection = undefined;
    const surface = listener;
    listener = undefined;
    if (opened !== undefined) await opened.close().catch(() => undefined);
    if (surface !== undefined) await surface.close().catch(() => undefined);
  }

  return {
    start,
    stop,
    reconfigure: async (next: RemoteSettings): Promise<void> => {
      if (next.enabled && next.tunnelConsent) {
        // While connecting or ready this is a no-op, so the settings echo from
        // `saveRoute` cannot restart the tunnel. From error or off it starts.
        await start();
        return;
      }
      await stop();
    },
    status: (): RemoteTunnelStatus => ({
      state: phase,
      ...(url === undefined ? {} : { url }),
      ...(errorMessage === undefined ? {} : { error: errorMessage }),
    }),
    dispose: async (): Promise<void> => {
      if (disposing) return;
      disposing = true;
      await stop();
      if (client !== undefined) await client.dispose().catch(() => undefined);
      client = undefined;
    },
    hostname: (): string | undefined =>
      // The full route form a phone sends as its Host header, not the relay's apex.
      hostname !== undefined && routeName !== undefined ? `${routeName}.${hostname}` : hostname,
  };
}
