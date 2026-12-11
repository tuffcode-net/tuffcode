import { describe, expect, it, vi } from 'vitest';
import { parseBrowserViewBounds } from './bridge';
import {
  attachBrowserBridge,
  attachSecretBridge,
  bootstrapWithLiveSecrets,
  createRetainer,
  deliverNotification,
  handleChildMessage,
  isExternalUrl,
  parseBrowserCall,
  parseNotifyRequest,
  parsePickFileRequest,
  parseTrayReport,
  type BrowserPage,
  type NotificationDelivery,
  type BootstrapInfo,
  type NotificationShowOptions,
  type SecretBridgeChild,
  type SecretBridgeLogger,
} from './bridge';
import type { SecretStore, SecretsStatus } from './secrets';

interface LogCall {
  message: string;
  fields: Record<string, unknown> | undefined;
}

function createLogger(): { logger: SecretBridgeLogger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  return {
    calls,
    logger: {
      warn: (message, fields) => {
        calls.push({ message, fields });
      },
    },
  };
}

function createChild(): { child: SecretBridgeChild; messages: unknown[] } {
  const messages: unknown[] = [];
  return {
    messages,
    child: {
      postMessage: (message) => {
        messages.push(message);
      },
    },
  };
}

interface StoreOptions {
  available?: boolean;
  backend?: string;
  /** Force the resolved mode; the default follows `available`. */
  mode?: 'safeStorage' | 'env' | 'unavailable';
  failGet?: Error;
  failSet?: Error;
}

function storeStatus(options: StoreOptions): SecretsStatus {
  const backend = options.backend ?? 'gnome_libsecret';
  const mode = options.mode ?? (options.available === false ? 'unavailable' : 'safeStorage');
  if (mode === 'safeStorage') {
    return { mode, backend, encryptionAvailable: true, detail: null };
  }
  if (mode === 'env') {
    return {
      mode,
      backend,
      encryptionAvailable: options.available ?? true,
      detail:
        'Tuffcode cannot store keys because it is running with TUFFCODE_SECRETS_BACKEND=env. Set the key in the environment of the Tuffcode process instead; nothing is written to disk.',
    };
  }
  return {
    mode,
    backend,
    encryptionAvailable: false,
    detail: `Tuffcode cannot store keys because no unlocked login keyring is available (safeStorage backend: ${backend}). Unlock your login keyring in GNOME Keyring or KWallet, or set a keyring password, then try again. To run without storing keys, start Tuffcode with TUFFCODE_SECRETS_BACKEND=env and set each key in its environment.`,
  };
}

function createStore(initial: Record<string, string> = {}, options: StoreOptions = {}) {
  const values = new Map(Object.entries(initial));
  const store: SecretStore = {
    status: () => storeStatus(options),
    available: () => storeStatus(options).mode === 'safeStorage',
    read: () => Object.fromEntries(values),
    write: () => undefined,
    get: (key) => {
      if (options.failGet !== undefined) throw options.failGet;
      return values.get(key);
    },
    set: (key, value) => {
      if (options.failSet !== undefined) throw options.failSet;
      values.set(key, value);
    },
    delete: (key) => {
      values.delete(key);
    },
    readAsync: async () => Object.fromEntries(values),
    writeAsync: async () => undefined,
    getAsync: async (key) => {
      if (options.failGet !== undefined) throw options.failGet;
      return values.get(key);
    },
    setAsync: async (key, value) => {
      if (options.failSet !== undefined) throw options.failSet;
      values.set(key, value);
    },
    deleteAsync: async (key) => {
      values.delete(key);
    },
  };
  return { store, values };
}

describe('bootstrapWithLiveSecrets', () => {
  const boot: BootstrapInfo = {
    port: 4321,
    token: 'token',
    version: '1.0.0',
    platform: 'linux',
    home: '/home/tester',
    secrets: {
      mode: 'unavailable',
      backend: 'basic_text',
      encryptionAvailable: false,
      detail: 'Tuffcode cannot store keys because no unlocked login keyring is available.',
    },
  };

  it('answers with the status read now, not the one captured at boot', () => {
    const next = bootstrapWithLiveSecrets(boot, {
      mode: 'safeStorage',
      backend: 'gnome_libsecret',
      encryptionAvailable: true,
      detail: null,
    });

    expect(next.secrets).toEqual({
      mode: 'safeStorage',
      backend: 'gnome_libsecret',
      encryptionAvailable: true,
      detail: null,
    });
    expect(next).toMatchObject({ port: 4321, token: 'token', home: '/home/tester' });
    // The stored reply is never mutated; a later request recomputes from it.
    expect(boot.secrets.mode).toBe('unavailable');
  });

  it('keeps the boot status when no live store exists yet', () => {
    expect(bootstrapWithLiveSecrets(boot, null)).toBe(boot);
  });
});

describe('handleChildMessage', () => {
  it('returns a stored secret for secret.get', async () => {
    const { child, messages } = createChild();
    const { store } = createStore({ openai: 'sk-test' });

    const reply = await handleChildMessage(
      child,
      { id: 'r1', type: 'secret.get', key: 'openai' },
      store,
    );

    expect(reply).toEqual({ id: 'r1', ok: true, value: 'sk-test' });
    expect(messages).toEqual([{ id: 'r1', ok: true, value: 'sk-test' }]);
  });

  it('answers secret.get for a missing key without a value property', async () => {
    const { child, messages } = createChild();
    const { store } = createStore();

    const reply = await handleChildMessage(
      child,
      { id: 'r2', type: 'secret.get', key: 'openai' },
      store,
    );

    expect(reply).toEqual({ id: 'r2', ok: true });
    expect(reply).not.toHaveProperty('value');
    expect(messages).toEqual([{ id: 'r2', ok: true }]);
  });

  it('stores a secret for secret.set and never echoes the value', async () => {
    const { child, messages } = createChild();
    const { store, values } = createStore();

    const reply = await handleChildMessage(
      child,
      { id: 'r3', type: 'secret.set', key: 'openai', value: 'sk-test' },
      store,
    );

    expect(values.get('openai')).toBe('sk-test');
    expect(reply).toEqual({ id: 'r3', ok: true });
    expect(reply).not.toHaveProperty('value');
    expect(messages).toEqual([{ id: 'r3', ok: true }]);
  });

  it('rejects an unknown message type', async () => {
    const { child, messages } = createChild();
    const { store } = createStore();

    const reply = await handleChildMessage(
      child,
      { id: 'r4', type: 'secret.delete', key: 'openai' },
      store,
    );

    expect(reply).toMatchObject({ id: 'r4', ok: false });
    expect(reply).toHaveProperty('error');
    expect(messages).toEqual([reply]);
  });

  it('rejects a request without a key', async () => {
    const { child } = createChild();
    const { store } = createStore();

    expect(await handleChildMessage(child, { id: 'r5', type: 'secret.get' }, store)).toMatchObject({
      id: 'r5',
      ok: false,
    });
    expect(
      await handleChildMessage(child, { id: 'r6', type: 'secret.set', value: 'sk-test' }, store),
    ).toMatchObject({ id: 'r6', ok: false });
  });

  it('rejects a secret.set without a string value', async () => {
    const { child } = createChild();
    const { store, values } = createStore();

    expect(
      await handleChildMessage(child, { id: 'r7', type: 'secret.set', key: 'openai' }, store),
    ).toMatchObject({ id: 'r7', ok: false });
    expect(
      await handleChildMessage(
        child,
        { id: 'r8', type: 'secret.set', key: 'openai', value: 42 },
        store,
      ),
    ).toMatchObject({ id: 'r8', ok: false });
    expect(values.size).toBe(0);
  });

  it('ignores a message without a usable id', async () => {
    const { child, messages } = createChild();
    const { store } = createStore();
    const { logger, calls } = createLogger();

    expect(
      await handleChildMessage(child, { type: 'secret.get', key: 'openai' }, store, logger),
    ).toBeNull();
    expect(await handleChildMessage(child, null, store, logger)).toBeNull();
    expect(await handleChildMessage(child, 'secret.get', store, logger)).toBeNull();
    expect(messages).toEqual([]);
    expect(calls).toHaveLength(3);
  });

  it('refuses reads and writes when the secret backend is unavailable', async () => {
    const { child, messages } = createChild();
    const { store, values } = createStore({ openai: 'sk-test' }, { available: false });

    const getReply = await handleChildMessage(
      child,
      { id: 'r9', type: 'secret.get', key: 'openai' },
      store,
    );
    const setReply = await handleChildMessage(
      child,
      { id: 'r10', type: 'secret.set', key: 'anthropic', value: 'sk-other' },
      store,
    );

    expect(getReply).toMatchObject({ id: 'r9', ok: false });
    expect(setReply).toMatchObject({ id: 'r10', ok: false });
    expect(getReply).toHaveProperty(
      'error',
      expect.stringMatching(/cannot store keys.*no unlocked login keyring.*gnome_libsecret/i),
    );
    expect(setReply).toHaveProperty('error', expect.stringMatching(/TUFFCODE_SECRETS_BACKEND=env/));
    expect(values).toEqual(new Map([['openai', 'sk-test']]));
    expect(messages).toEqual([getReply, setReply]);
  });

  it('refuses a set in env mode and writes nothing', async () => {
    const { child, messages } = createChild();
    const { store, values } = createStore({}, { mode: 'env' });

    const reply = await handleChildMessage(
      child,
      { id: 'r-env', type: 'secret.set', key: 'provider:prv_1', value: 'sk-env' },
      store,
    );

    expect(reply).toMatchObject({ id: 'r-env', ok: false });
    expect(reply).toHaveProperty('error', expect.stringMatching(/TUFFCODE_SECRETS_BACKEND=env/));
    expect(values.size).toBe(0);
    expect(messages).toEqual([reply]);
  });

  it('never puts a secret value in a reply or a log line', async () => {
    const secret = 'sk-super-secret-sentinel';
    const { child, messages } = createChild();
    const { store } = createStore({}, { failSet: new Error(secret) });
    const { logger, calls } = createLogger();

    await handleChildMessage(
      child,
      { id: 'r11', type: 'secret.set', key: 'openai', value: secret },
      store,
      logger,
    );
    await handleChildMessage(
      child,
      { id: 'r12', type: 'secret.set', key: 'openai', value: secret },
      createStore().store,
      logger,
    );

    expect(JSON.stringify(messages)).not.toContain(secret);
    expect(JSON.stringify(calls)).not.toContain(secret);
  });

  it('reports store failures without leaking their messages', async () => {
    const { child } = createChild();
    const { store } = createStore({}, { failGet: new Error('sk-leaked-in-error') });
    const { logger, calls } = createLogger();

    const reply = await handleChildMessage(
      child,
      { id: 'r13', type: 'secret.get', key: 'openai' },
      store,
      logger,
    );

    expect(reply).toMatchObject({ id: 'r13', ok: false });
    expect(JSON.stringify(reply)).not.toContain('sk-leaked-in-error');
    expect(JSON.stringify(calls)).not.toContain('sk-leaked-in-error');
  });

  it('keeps answering while a secret write waits on the keyring', async () => {
    const { child, messages } = createChild();
    const gate = Promise.withResolvers<void>();
    const base = createStore({ other: 'ok' }).store;
    const store: SecretStore = {
      ...base,
      setAsync: async () => {
        await gate.promise;
      },
    };

    const slow = handleChildMessage(
      child,
      { id: 'slow', type: 'secret.set', key: 'openai', value: 'sk-test' },
      store,
    );
    const fast = await handleChildMessage(
      child,
      { id: 'fast', type: 'secret.get', key: 'other' },
      store,
    );

    expect(fast).toEqual({ id: 'fast', ok: true, value: 'ok' });
    expect(messages).toEqual([{ id: 'fast', ok: true, value: 'ok' }]);

    gate.resolve();
    await expect(slow).resolves.toEqual({ id: 'slow', ok: true });
    expect(messages).toEqual([
      { id: 'fast', ok: true, value: 'ok' },
      { id: 'slow', ok: true },
    ]);
  });

  it('reports success for a slow write that completes before the timeout', async () => {
    const { child, messages } = createChild();
    const base = createStore({}).store;
    const values = new Map<string, string>();
    const gate = Promise.withResolvers<void>();
    const store: SecretStore = {
      ...base,
      setAsync: async (key, value) => {
        await gate.promise;
        values.set(key, value);
      },
    };

    const pending = handleChildMessage(
      child,
      { id: 'slow-write', type: 'secret.set', key: 'openai', value: 'sk-test' },
      store,
      undefined,
      100,
    );
    gate.resolve();

    await expect(pending).resolves.toEqual({ id: 'slow-write', ok: true });
    expect(values.get('openai')).toBe('sk-test');
    expect(messages).toEqual([{ id: 'slow-write', ok: true }]);
  });

  it('returns a timeout reply instead of hanging on a stuck store', async () => {
    const { child, messages } = createChild();
    const base = createStore({ openai: 'sk-test' }).store;
    const store: SecretStore = {
      ...base,
      getAsync: () => new Promise<string | undefined>(() => undefined),
    };

    const reply = await handleChildMessage(
      child,
      { id: 'stuck', type: 'secret.get', key: 'openai' },
      store,
      undefined,
      10,
    );

    expect(reply).toMatchObject({ id: 'stuck', ok: false });
    expect(reply).toHaveProperty('error', expect.stringMatching(/Unlock the keyring/));
    expect(messages).toEqual([reply]);
  });

  it('does not throw when the child cannot receive the reply', async () => {
    const { logger, calls } = createLogger();
    const child: SecretBridgeChild = {
      postMessage: () => {
        throw new Error('process is gone');
      },
    };
    const { store } = createStore({ openai: 'sk-test' });

    const reply = await handleChildMessage(
      child,
      { id: 'r14', type: 'secret.get', key: 'openai' },
      store,
      logger,
    );
    expect(reply).toMatchObject({ id: 'r14', ok: true, value: 'sk-test' });
    expect(calls).toHaveLength(1);
  });
});

describe('attachSecretBridge', () => {
  it('routes server messages through the secret store', async () => {
    const messages: unknown[] = [];
    const listeners: Array<(message: unknown) => void> = [];
    const host = {
      postMessage: (message: unknown) => {
        messages.push(message);
      },
      on: (_event: 'message', listener: (message: unknown) => void) => {
        listeners.push(listener);
      },
    };
    const { store } = createStore({ openai: 'sk-test' });

    attachSecretBridge(host, store);

    expect(listeners).toHaveLength(1);
    listeners[0]?.({ id: 'r15', type: 'secret.get', key: 'openai' });
    await vi.waitFor(() => {
      expect(messages).toEqual([{ id: 'r15', ok: true, value: 'sk-test' }]);
    });
  });
});

describe('round 4 bridge validation', () => {
  it('accepts a titled notification with a safe route and drops the rest', () => {
    expect(
      parseNotifyRequest({
        title: ' Turn finished ',
        body: 'Fix login',
        route: '/project/p1/thread/t1',
      }),
    ).toEqual({
      title: 'Turn finished',
      body: 'Fix login',
      route: '/project/p1/thread/t1',
      silent: false,
    });
    expect(
      parseNotifyRequest({ title: 'x', body: '', route: 'https://evil.example', silent: true }),
    ).toEqual({
      title: 'x',
      body: '',
      silent: true,
    });
    expect(parseNotifyRequest({ body: 'no title' })).toBeNull();
    expect(parseNotifyRequest('nope')).toBeNull();
  });

  it('opens only web links externally', () => {
    expect(isExternalUrl('https://github.com/anthropics/skills')).toBe(true);
    expect(isExternalUrl('http://localhost:5173')).toBe(true);
    expect(isExternalUrl('file:///C:/Windows/System32/cmd.exe')).toBe(false);
    expect(isExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isExternalUrl(42)).toBe(false);
  });

  it('keeps only plain extensions for the file picker', () => {
    expect(
      parsePickFileRequest({ extensions: ['zip', 'skill', '../x', 'md'], title: 'Upload plugin' }),
    ).toEqual({
      extensions: ['zip', 'skill', 'md'],
      title: 'Upload plugin',
    });
    expect(parsePickFileRequest({ extensions: [] })).toBeNull();
  });
});

describe('round 5 notification delivery', () => {
  it('rejects an overlong title or body and keeps an unsafe route out of the payload', () => {
    expect(parseNotifyRequest({ title: 'x'.repeat(120), body: 'y'.repeat(400) })).toEqual({
      title: 'x'.repeat(120),
      body: 'y'.repeat(400),
      silent: false,
    });
    expect(parseNotifyRequest({ title: 'x'.repeat(121), body: 'ok' })).toBeNull();
    expect(parseNotifyRequest({ title: 'ok', body: 'y'.repeat(401) })).toBeNull();
    expect(parseNotifyRequest({ title: 'ok', body: 'ok', route: '/project/p1/thread/t1' })).toEqual(
      { title: 'ok', body: 'ok', route: '/project/p1/thread/t1', silent: false },
    );
    expect(parseNotifyRequest({ title: 'ok', body: 'ok', route: 'https://evil.example' })).toEqual({
      title: 'ok',
      body: 'ok',
      silent: false,
    });
    expect(
      parseNotifyRequest({ title: 'ok', body: 'ok', route: '/project/p1/thread/t1\n' }),
    ).toEqual({
      title: 'ok',
      body: 'ok',
      silent: false,
    });
  });

  it('returns supported and shown when the daemon confirms the notification', async () => {
    const shown: { options: NotificationShowOptions; route: string | undefined }[] = [];
    const delivery: NotificationDelivery = {
      isSupported: () => true,
      show: async (options, route) => {
        shown.push({ options, route });
        return { shown: true };
      },
    };
    const result = await deliverNotification(
      {
        title: 'Test notification',
        body: 'Tuffcode notifications are working.',
        route: '/project/p1/thread/t1',
        silent: false,
      },
      delivery,
    );
    expect(result).toEqual({ supported: true, shown: true });
    expect(shown).toEqual([
      {
        options: {
          title: 'Test notification',
          body: 'Tuffcode notifications are working.',
          silent: false,
        },
        route: '/project/p1/thread/t1',
      },
    ]);
  });

  it('reports an unsupported system, a daemon failure and a thrown show', async () => {
    expect(
      await deliverNotification(
        { title: 'Test notification', body: 'hi' },
        {
          isSupported: () => false,
          show: async () => {
            throw new Error('show must not run when unsupported');
          },
        },
      ),
    ).toEqual({ supported: false, shown: false });

    expect(
      await deliverNotification(
        { title: 'Test notification', body: 'hi' },
        {
          isSupported: () => true,
          show: async () => ({ shown: false, error: 'no notification daemon' }),
        },
      ),
    ).toEqual({ supported: true, shown: false, error: 'no notification daemon' });

    expect(
      await deliverNotification(
        { title: 'Test notification', body: 'hi' },
        {
          isSupported: () => true,
          show: async () => {
            throw new Error('daemon gone');
          },
        },
      ),
    ).toEqual({ supported: true, shown: false, error: 'daemon gone' });

    expect(
      await deliverNotification(
        { title: 'Test notification', body: 'hi' },
        {
          isSupported: () => true,
          show: async () => ({ shown: false }),
        },
      ),
    ).toEqual({ supported: true, shown: false });
  });
});

describe('createRetainer', () => {
  it('evicts the oldest entry and releases by id', () => {
    const retainer = createRetainer<{ name: string }>(2);
    const first = retainer.retain({ name: 'first' });
    const second = retainer.retain({ name: 'second' });
    expect(retainer.size()).toBe(2);

    const third = retainer.retain({ name: 'third' });
    expect(retainer.size()).toBe(2);

    retainer.release(first);
    expect(retainer.size()).toBe(2);

    retainer.release(third);
    expect(retainer.size()).toBe(1);

    retainer.release(second);
    expect(retainer.size()).toBe(0);
  });

  it('rejects a limit that cannot bound anything', () => {
    expect(() => createRetainer(0)).toThrow(/positive integer/);
    expect(() => createRetainer(-1)).toThrow(/positive integer/);
  });
});

describe('parseTrayReport', () => {
  it('keeps ids and booleans and ignores everything else', () => {
    expect(
      parseTrayReport({
        runningThreadIds: ['thr_a', 'thr_b'],
        keepInTray: true,
        remoteEnabled: true,
        awaitingApproval: true,
        secret: 'must not survive',
      }),
    ).toEqual({
      runningThreadIds: ['thr_a', 'thr_b'],
      keepInTray: true,
      remoteEnabled: true,
      awaitingApproval: true,
    });
  });

  it('defaults absent booleans to false', () => {
    expect(parseTrayReport({ runningThreadIds: [] })).toEqual({
      runningThreadIds: [],
      keepInTray: false,
      remoteEnabled: false,
      awaitingApproval: false,
    });
  });

  it('rejects malformed or oversized reports', () => {
    expect(parseTrayReport(null)).toBeNull();
    expect(parseTrayReport('tray')).toBeNull();
    expect(parseTrayReport({ runningThreadIds: 'thr_a' })).toBeNull();
    expect(parseTrayReport({ runningThreadIds: ['has space'] })).toBeNull();
    expect(parseTrayReport({ runningThreadIds: [42] })).toBeNull();
    expect(
      parseTrayReport({
        runningThreadIds: Array.from({ length: 201 }, (_, index) => `thr_${index}`),
      }),
    ).toBeNull();
  });
});

function fakeHost(): {
  host: {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (message: unknown) => void): void;
  };
  messages: unknown[];
  send(message: unknown): void;
} {
  const messages: unknown[] = [];
  const listeners: Array<(message: unknown) => void> = [];
  return {
    host: {
      postMessage: (message) => {
        messages.push(message);
      },
      on: (_event, listener) => {
        listeners.push(listener);
      },
    },
    messages,
    send: (message) => {
      for (const listener of listeners) listener(message);
    },
  };
}

function fakeBrowserPage(): {
  page: BrowserPage;
  emit(event: string): void;
  loaded: string[];
  consoleEntries: Array<{ level: string; text: string }>;
  requestEntries: Array<{ method: string; url: string; status: number }>;
  destroyed(): boolean;
} {
  const state = { url: '', title: '', loading: false };
  const listeners = new Map<string, Array<() => void>>();
  const loaded: string[] = [];
  const consoleEntries: Array<{ level: string; text: string }> = [];
  const requestEntries: Array<{ method: string; url: string; status: number }> = [];
  let isDestroyed = false;
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const page: BrowserPage = {
    loadURL: async (url) => {
      loaded.push(url);
      state.url = url;
      state.title = 'Example Domain';
    },
    getURL: () => state.url,
    getTitle: () => state.title,
    isLoading: () => state.loading,
    canGoBack: () => false,
    canGoForward: () => false,
    on: (event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    cdp: () => ({
      sendCommand: async (method, params) => {
        cdpCalls.push({ method, params });
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'RootWebArea' }, name: { value: 'Example Domain' } },
              {
                role: { value: 'heading' },
                name: { value: 'Example Domain' },
                backendDOMNodeId: 3,
              },
              {
                role: { value: 'link' },
                name: { value: 'More information...' },
                backendDOMNodeId: 4,
              },
            ],
          };
        }
        if (method === 'DOM.getFlattenedDocument') {
          return { nodes: [{ nodeId: 1, nodeName: 'BODY' }] };
        }
        return {};
      },
    }),
    capture: async () => ({ data: 'cG5n', mediaType: 'image/png', width: 800, height: 600 }),
    consoleEntries: () => [...consoleEntries],
    requestEntries: () => [...requestEntries],
    destroy: () => {
      isDestroyed = true;
    },
  };
  return {
    page,
    consoleEntries,
    requestEntries,
    emit: (event) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    loaded,
    destroyed: () => isDestroyed,
  };
}

describe('browser bridge', () => {
  it('accepts only http(s) navigate calls and the state probe', () => {
    expect(parseBrowserCall({ method: 'state' })).toEqual({ method: 'state' });
    expect(parseBrowserCall({ method: 'navigate', url: 'https://example.com' })).toEqual({
      method: 'navigate',
      url: 'https://example.com',
    });
    expect(parseBrowserCall({ method: 'navigate', url: 'http://localhost:3000' })).toEqual({
      method: 'navigate',
      url: 'http://localhost:3000',
    });
    expect(parseBrowserCall({ method: 'navigate', url: 'javascript:alert(1)' })).toBeNull();
    expect(parseBrowserCall({ method: 'navigate', url: 'file:///etc/passwd' })).toBeNull();
    expect(parseBrowserCall({ method: 'navigate', url: 'data:text/html,hi' })).toBeNull();
    expect(parseBrowserCall({ method: 'navigate' })).toBeNull();
    expect(parseBrowserCall({ method: 'click', selector: 'a' })).toBeNull();
    expect(parseBrowserCall('navigate')).toBeNull();
  });

  it('carries approval and permission mode on a navigate call and drops an invalid mode', () => {
    expect(
      parseBrowserCall({
        method: 'navigate',
        url: 'http://localhost:3000',
        approved: true,
        mode: 'full-auto',
      }),
    ).toEqual({
      method: 'navigate',
      url: 'http://localhost:3000',
      approved: true,
      mode: 'full-auto',
    });
    // An unknown mode is dropped rather than trusted; the decision falls back to ask.
    expect(
      parseBrowserCall({ method: 'navigate', url: 'http://localhost:3000', mode: 'yolo' }),
    ).toEqual({ method: 'navigate', url: 'http://localhost:3000' });
  });

  it('keeps server-supplied act identity and grading, and drops an invalid backend id', () => {
    expect(
      parseBrowserCall({
        method: 'act',
        action: 'click',
        ref: 2,
        role: 'button',
        name: 'Send',
        backendId: 42,
        expectedSubmit: true,
        expectedPassword: false,
        expectedForm: true,
        expectedUnclassified: false,
        replace: true,
      }),
    ).toEqual({
      method: 'act',
      action: 'click',
      ref: 2,
      role: 'button',
      name: 'Send',
      backendId: 42,
      expectedSubmit: true,
      expectedPassword: false,
      expectedForm: true,
      expectedUnclassified: false,
      replace: true,
    });
    expect(
      parseBrowserCall({
        method: 'act',
        action: 'click',
        ref: 2,
        role: 'button',
        name: 'Send',
        backendId: -1,
      }),
    ).toEqual({ method: 'act', action: 'click', ref: 2, role: 'button', name: 'Send' });
  });

  it('navigates a hidden page, replies with url and title, and pushes state', async () => {
    const { host, messages, send } = fakeHost();
    const page = fakeBrowserPage();
    const bridge = attachBrowserBridge(host, {
      createPage: () => page.page,
      notify: (message) => messages.push(message),
    });

    send({
      id: 'b1',
      type: 'browser.call',
      call: { method: 'navigate', url: 'https://example.com' },
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 'b1',
        type: 'browser.reply',
        ok: true,
        value: { method: 'navigate', url: 'https://example.com', title: 'Example Domain' },
      }),
    );
    expect(page.loaded).toEqual(['https://example.com']);

    page.emit('did-stop-loading');
    expect(messages).toContainEqual({
      type: 'browser.state',
      state: {
        url: 'https://example.com',
        title: 'Example Domain',
        loading: false,
        canGoBack: false,
        canGoForward: false,
      },
    });

    bridge.takeover(true);
    expect(messages).toContainEqual({ type: 'browser.takeover', active: true });

    bridge.dispose();
    expect(page.destroyed()).toBe(true);
  });

  it('answers a state call with the current page state', async () => {
    const { host, messages, send } = fakeHost();
    const page = fakeBrowserPage();
    attachBrowserBridge(host, {
      createPage: () => page.page,
      notify: (message) => messages.push(message),
    });

    send({ id: 'b2', type: 'browser.call', call: { method: 'state' } });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 'b2',
        type: 'browser.reply',
        ok: true,
        value: {
          method: 'state',
          state: {
            url: '',
            title: '',
            loading: false,
            canGoBack: false,
            canGoForward: false,
          },
        },
      }),
    );
  });

  it('refuses an unsupported call without creating a page', () => {
    const { host, messages, send } = fakeHost();
    let created = 0;
    attachBrowserBridge(host, {
      createPage: () => {
        created += 1;
        return fakeBrowserPage().page;
      },
      notify: (message) => messages.push(message),
    });

    send({
      id: 'b3',
      type: 'browser.call',
      call: { method: 'navigate', url: 'file:///etc/passwd' },
    });

    expect(messages).toEqual([
      { id: 'b3', type: 'browser.reply', ok: false, error: 'Unsupported browser call.' },
    ]);
    expect(created).toBe(0);
  });

  it('leaves a browser call to the browser bridge instead of answering it as a secret error', async () => {
    const { child, messages } = createChild();
    const { store } = createStore();

    const reply = await handleChildMessage(
      child,
      { id: 'b4', type: 'browser.call', call: { method: 'state' } },
      store,
    );

    expect(reply).toBeNull();
    expect(messages).toEqual([]);
  });

  it('ignores secret traffic on the same port', () => {
    const { host, messages, send } = fakeHost();
    attachBrowserBridge(host, {
      createPage: () => fakeBrowserPage().page,
      notify: (message) => messages.push(message),
    });

    send({ id: 'r20', type: 'secret.get', key: 'openai' });

    expect(messages).toEqual([]);
  });

  it('answers a snapshot read with the page outline', async () => {
    const { host, messages, send } = fakeHost();
    const page = fakeBrowserPage();
    attachBrowserBridge(host, {
      createPage: () => page.page,
      notify: (message) => messages.push(message),
    });

    send({ id: 'b5', type: 'browser.call', call: { method: 'read', action: 'snapshot' } });

    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 'b5',
        type: 'browser.reply',
        ok: true,
        value: {
          method: 'read',
          action: 'snapshot',
          data: {
            action: 'snapshot',
            url: '',
            title: '',
            nodes: [
              { role: 'heading', name: 'Example Domain', backendId: 3 },
              { role: 'link', name: 'More information...', backendId: 4 },
            ],
            truncated: false,
          },
        },
      }),
    );
  });

  it('answers console, requests and url reads', async () => {
    const { host, messages, send } = fakeHost();
    const page = fakeBrowserPage();
    page.consoleEntries.push({ level: 'error', text: 'boom' });
    page.requestEntries.push({ method: 'GET', url: 'https://example.test/app.js', status: 404 });
    attachBrowserBridge(host, {
      createPage: () => page.page,
      notify: (message) => messages.push(message),
    });

    send({ id: 'b6', type: 'browser.call', call: { method: 'read', action: 'console' } });
    send({ id: 'b7', type: 'browser.call', call: { method: 'read', action: 'requests' } });
    send({ id: 'b8', type: 'browser.call', call: { method: 'read', action: 'url' } });

    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages).toContainEqual({
      id: 'b6',
      type: 'browser.reply',
      ok: true,
      value: {
        method: 'read',
        action: 'console',
        data: { action: 'console', entries: [{ level: 'error', text: 'boom' }], truncated: false },
      },
    });
    expect(messages).toContainEqual({
      id: 'b7',
      type: 'browser.reply',
      ok: true,
      value: {
        method: 'read',
        action: 'requests',
        data: {
          action: 'requests',
          entries: [{ method: 'GET', url: 'https://example.test/app.js', status: 404 }],
          truncated: false,
        },
      },
    });
    expect(messages).toContainEqual({
      id: 'b8',
      type: 'browser.reply',
      ok: true,
      value: { method: 'read', action: 'url', data: { action: 'url', url: '', title: '' } },
    });
  });
});

describe('parseBrowserViewBounds', () => {
  it('rounds CSS pixels once and rejects malformed input', () => {
    expect(parseBrowserViewBounds({ x: 10.4, y: 20.6, width: 300.2, height: 200.9 })).toEqual({
      x: 10,
      y: 21,
      width: 300,
      height: 201,
    });
    expect(parseBrowserViewBounds({ x: 0, y: 0, width: -5, height: 10 })).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 10,
    });
    expect(parseBrowserViewBounds({ x: 0, y: 0, width: 10 })).toBeNull();
    expect(parseBrowserViewBounds({ x: '1', y: 0, width: 10, height: 10 })).toBeNull();
    expect(parseBrowserViewBounds({ x: Number.NaN, y: 0, width: 10, height: 10 })).toBeNull();
    expect(parseBrowserViewBounds(null)).toBeNull();
    expect(parseBrowserViewBounds([1, 2, 3, 4])).toBeNull();
  });
});
