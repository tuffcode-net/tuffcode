import type { RemoteSettings } from '@tuffcode/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRemoteTunnel,
  type RemoteTunnelDeps,
  type TunnelClientFactory,
  type TunnelSdkClient,
} from './remote-tunnel.js';

const SETTINGS: RemoteSettings = {
  enabled: false,
  bindHost: '127.0.0.1',
  port: 4310,
  publicUrl: '',
  allowedOrigins: [],
  allowInsecureLan: false,
  tunnelConsent: false,
  tunnelRoute: '',
};

interface RecordedConnection {
  closed: Promise<void>;
  close(): Promise<void>;
  settle(): void;
}

interface FakeTunnel {
  factory: TunnelClientFactory;
  connectCalls: Array<Record<string, string>>;
  ensureCalls: number;
  connections: RecordedConnection[];
}

function createFakeClient(): FakeTunnel {
  const fake: FakeTunnel = {
    factory: async () => {
      throw new Error('the fake factory was not installed');
    },
    connectCalls: [],
    ensureCalls: 0,
    connections: [],
  };
  const client: TunnelSdkClient = {
    ensure: async () => {
      fake.ensureCalls += 1;
      return { hostname: 'a1b2c3d4.opentunnel.xyz' };
    },
    connect: async (input) => {
      fake.connectCalls.push(input.routes);
      let settled = false;
      let settleClosed: (() => void) | undefined;
      const closed = new Promise<void>((resolve) => {
        settleClosed = () => {
          settled = true;
          resolve();
        };
      });
      let closeCount = 0;
      const connection: RecordedConnection = {
        closed,
        close: async () => {
          closeCount += 1;
          if (!settled) settleClosed?.();
        },
        settle: () => settleClosed?.(),
      };
      fake.connections.push(connection);
      return {
        tunnel: { hostname: 'a1b2c3d4.opentunnel.xyz' },
        closed,
        close: connection.close,
      };
    },
    dispose: async () => undefined,
  };
  fake.factory = async () => client;
  return fake;
}

function createTunnel(overrides: Partial<RemoteTunnelDeps> = {}) {
  const settings: RemoteSettings = { ...SETTINGS };
  const fake = createFakeClient();
  const warnings: Array<{ message: string; code?: string }> = [];
  const listeners: Array<{ target: string; closes: number }> = [];
  let listenerCount = 0;
  let nextTarget = 43100;
  const saveRouteCalls: string[] = [];
  const deps: RemoteTunnelDeps = {
    getRemote: () => settings,
    saveRoute: (route) => {
      saveRouteCalls.push(route);
      settings.tunnelRoute = route;
    },
    createListener: async () => {
      listenerCount += 1;
      const surface = { target: `127.0.0.1:${nextTarget}`, closes: 0 };
      nextTarget += 1;
      listeners.push(surface);
      return {
        target: surface.target,
        close: async () => {
          surface.closes += 1;
        },
      };
    },
    emitWarning: (payload) => warnings.push(payload),
    clientFactory: fake.factory,
    retryDelay: () => 0,
    ensureTimeoutMs: 5_000,
    ...overrides,
  };
  return {
    settings,
    fake,
    warnings,
    listeners,
    saveRouteCalls,
    get createListenerCalls() {
      return listenerCount;
    },
    deps,
    tunnel: createRemoteTunnel(deps),
  };
}

describe('remote tunnel', () => {
  afterEach(() => {
    // Everything here is fake: the fake client and listener hold no real resources,
    // so no dispose is needed between tests.
  });

  it('starts with consent and reports ready with the relay URL', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;

    await setup.tunnel.reconfigure(setup.settings);

    expect(setup.fake.connectCalls).toHaveLength(1);
    const target = setup.listeners[0]?.target ?? 'missing';
    const route = Object.keys(setup.fake.connectCalls[0] ?? {})[0] ?? '';
    // The generated route label is the connect key, 8 lowercase hex characters.
    expect(route).toMatch(/^[0-9a-f]{8}$/);
    expect(setup.fake.connectCalls[0]).toEqual({ [route]: target });
    expect(setup.saveRouteCalls).toEqual([route]);
    expect(setup.createListenerCalls).toBe(1);
    const status = setup.tunnel.status();
    expect(status.state).toBe('ready');
    expect(status.url).toBe(`https://${route}.a1b2c3d4.opentunnel.xyz`);
    // The full route form a phone sends as its Host header, not the relay's apex.
    expect(setup.tunnel.hostname()).toBe(`${route}.a1b2c3d4.opentunnel.xyz`);
  });

  it('without consent or with enabled false stays off and never connects', async () => {
    const withoutConsent = createTunnel();
    withoutConsent.settings.enabled = true;
    await withoutConsent.tunnel.reconfigure(withoutConsent.settings);
    expect(withoutConsent.tunnel.status()).toEqual({ state: 'off' });
    expect(withoutConsent.fake.connectCalls).toHaveLength(0);

    const disabled = createTunnel();
    disabled.settings.tunnelConsent = true;
    await disabled.tunnel.reconfigure(disabled.settings);
    expect(disabled.tunnel.status()).toEqual({ state: 'off' });
    expect(disabled.fake.connectCalls).toHaveLength(0);
  });

  it('reuses a persisted route label instead of generating a new one', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    setup.settings.tunnelRoute = 'deadbeef';

    await setup.tunnel.reconfigure(setup.settings);

    expect(setup.saveRouteCalls).toEqual([]);
    expect(Object.keys(setup.fake.connectCalls[0] ?? {})).toEqual(['deadbeef']);
    expect(setup.tunnel.status().url).toBe('https://deadbeef.a1b2c3d4.opentunnel.xyz');
  });

  it('reconfigure to disabled stops and awaits the connection close', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    await setup.tunnel.reconfigure(setup.settings);
    expect(setup.tunnel.status().state).toBe('ready');

    setup.settings.enabled = false;
    await setup.tunnel.reconfigure(setup.settings);

    expect(setup.tunnel.status()).toEqual({ state: 'off' });
    expect(setup.listeners[0]?.closes).toBe(1);
    expect(setup.tunnel.hostname()).toBeUndefined();
  });

  it('a reconfigure echo while running does not reconnect', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    await setup.tunnel.reconfigure(setup.settings);
    expect(setup.tunnel.status().state).toBe('ready');

    // The saveRoute echo patches tunnelRoute; the tunnel is running, so no reconnect.
    await setup.tunnel.reconfigure(setup.settings);

    expect(setup.fake.connectCalls).toHaveLength(1);
    expect(setup.tunnel.status().state).toBe('ready');
  });

  it('retries a rejecting connect to ready on the zero delay schedule', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    let attempts = 0;
    const flaky: TunnelClientFactory = async () => {
      const base = await setup.fake.factory();
      return {
        ...base,
        connect: async (input) => {
          attempts += 1;
          if (attempts < 3) throw new Error('relay briefly unavailable');
          return base.connect(input);
        },
      };
    };
    const tunnel = createRemoteTunnel({ ...setup.deps, clientFactory: flaky });

    await tunnel.reconfigure(setup.settings);

    expect(attempts).toBe(3);
    expect(tunnel.status().state).toBe('ready');
  });

  it('always rejecting connect settles on error after the cap', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    const rejecting: TunnelClientFactory = async () => {
      const base = await setup.fake.factory();
      return {
        ...base,
        connect: async () => {
          throw new Error('the relay refused the bridge');
        },
      };
    };
    const tunnel = createRemoteTunnel({
      ...setup.deps,
      clientFactory: rejecting,
      maxConnectAttempts: 3,
    });

    await tunnel.reconfigure(setup.settings);

    expect(tunnel.status().state).toBe('error');
    expect(tunnel.status().error).toContain('relay');
    expect(setup.warnings.map((warning) => warning.code)).toEqual([]);
  });

  it('the relay unreachable message is the explicit failure text', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    const unreachable: TunnelClientFactory = async () => {
      const base = await setup.fake.factory();
      return {
        ...base,
        ensure: async () => {
          throw new Error('fetch failed');
        },
      };
    };
    const tunnel = createRemoteTunnel({ ...setup.deps, clientFactory: unreachable });

    await tunnel.reconfigure(setup.settings);

    const status = tunnel.status();
    expect(status.state).toBe('error');
    expect(status.error).toBe(
      'The relay could not be reached. Check your connection and press Pair device again. ' +
        'Pairing on this network still works.',
    );
  });

  it('an ensure timeout settles on the resume text', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    const hanging: TunnelClientFactory = async () => {
      const base = await setup.fake.factory();
      return {
        ...base,
        ensure: () => new Promise<{ hostname: string }>(() => undefined),
      };
    };
    const tunnel = createRemoteTunnel({
      ...setup.deps,
      clientFactory: hanging,
      ensureTimeoutMs: 20,
    });

    await tunnel.reconfigure(setup.settings);

    const status = tunnel.status();
    expect(status.state).toBe('error');
    expect(status.error).toBe(
      'Setting up remote access timed out. Press Pair device to resume; it continues where it left off.',
    );
  });

  it('the connection closing unexpectedly is fatal with one warning', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    await setup.tunnel.reconfigure(setup.settings);
    expect(setup.tunnel.status().state).toBe('ready');

    setup.fake.connections[0]?.settle();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(setup.tunnel.status().state).toBe('error');
    expect(setup.warnings).toHaveLength(1);
    expect(setup.warnings[0]?.code).toBe('remote-tunnel-failed');
  });

  it('an intentional stop never reads as a closed failure', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    await setup.tunnel.reconfigure(setup.settings);
    setup.settings.enabled = false;
    await setup.tunnel.reconfigure(setup.settings);

    expect(setup.tunnel.status()).toEqual({ state: 'off' });
    expect(setup.warnings).toEqual([]);
  });

  it('dispose is idempotent', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    await setup.tunnel.reconfigure(setup.settings);

    await setup.tunnel.dispose();
    await setup.tunnel.dispose();

    expect(setup.tunnel.status()).toEqual({ state: 'off' });
    expect(setup.listeners[0]?.closes).toBe(1);
  });

  it('a fresh setup after an error opens a new listener and closes the stale one', async () => {
    const setup = createTunnel();
    setup.settings.enabled = true;
    setup.settings.tunnelConsent = true;
    let attempts = 0;
    const flaky: TunnelClientFactory = async () => {
      const base = await setup.fake.factory();
      return {
        ...base,
        ensure: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('ENOTFOUND api.opentunnel.xyz');
          return base.ensure();
        },
      };
    };
    const tunnel = createRemoteTunnel({ ...setup.deps, clientFactory: flaky });

    await tunnel.reconfigure(setup.settings);
    expect(tunnel.status().state).toBe('error');

    await tunnel.reconfigure(setup.settings);
    expect(tunnel.status().state).toBe('ready');
    expect(setup.listeners[0]?.closes).toBe(1);
    expect(setup.createListenerCalls).toBe(2);
  });
});
