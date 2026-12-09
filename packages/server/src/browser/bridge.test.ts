import { describe, expect, it } from 'vitest';
import { browserRefRegistry } from '@tuffcode/contracts';
import {
  TAKEOVER_MESSAGE,
  createBrowserBridge,
  type BrowserPort,
  type BrowserState,
} from './bridge.js';

function fakePort(): {
  port: BrowserPort;
  sent: Record<string, unknown>[];
  deliver(message: unknown): void;
  close(): void;
} {
  const sent: Record<string, unknown>[] = [];
  const messages: ((message?: unknown) => void)[] = [];
  const closes: ((message?: unknown) => void)[] = [];
  const port: BrowserPort = {
    postMessage: (message) => {
      sent.push(message as Record<string, unknown>);
    },
    on: (event, listener) => {
      (event === 'message' ? messages : closes).push(listener);
    },
    off: (event, listener) => {
      const list = event === 'message' ? messages : closes;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
  };
  return {
    port,
    sent,
    deliver: (message) => {
      for (const listener of messages) listener(message);
    },
    close: () => {
      for (const listener of closes) listener();
    },
  };
}

const STATE: BrowserState = {
  url: 'https://example.com/',
  title: 'Example Domain',
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

describe('createBrowserBridge', () => {
  it('sends a navigate call and resolves the typed reply', async () => {
    const { port, sent, deliver } = fakePort();
    const browser = createBrowserBridge(port);

    const pending = browser.call({ method: 'navigate', url: 'https://example.com' });
    const request = sent[0];
    expect(request?.['type']).toBe('browser.call');
    expect(request?.['call']).toEqual({ method: 'navigate', url: 'https://example.com' });
    const id = request?.['id'];
    expect(typeof id).toBe('string');

    deliver({
      id,
      type: 'browser.reply',
      ok: true,
      value: { method: 'navigate', url: STATE.url, title: STATE.title },
    });
    await expect(pending).resolves.toEqual({
      method: 'navigate',
      url: STATE.url,
      title: STATE.title,
    });
  });

  it('validates a state reply', async () => {
    const { port, sent, deliver } = fakePort();
    const browser = createBrowserBridge(port);

    const pending = browser.call({ method: 'state' });
    deliver({ id: sent[0]?.['id'], ok: true, value: { method: 'state', state: STATE } });

    await expect(pending).resolves.toEqual({ method: 'state', state: STATE });
  });

  it('rejects a call that times out', async () => {
    const { port } = fakePort();
    const browser = createBrowserBridge(port, { timeoutMs: 10 });

    await expect(browser.call({ method: 'state' })).rejects.toThrow(/timed out after 10ms/);
  });

  it('ignores a reply with an unknown id', async () => {
    const { port, sent, deliver } = fakePort();
    const browser = createBrowserBridge(port);

    const pending = browser.call({ method: 'state' });
    deliver({ id: 'brw_unknown', ok: true, value: { method: 'state', state: STATE } });
    deliver({ id: sent[0]?.['id'], ok: true, value: { method: 'state', state: STATE } });

    await expect(pending).resolves.toEqual({ method: 'state', state: STATE });
  });

  it('rejects a malformed reply instead of resolving it', async () => {
    const { port, sent, deliver } = fakePort();
    const browser = createBrowserBridge(port);

    const pending = browser.call({ method: 'navigate', url: 'https://example.com' });
    deliver({ id: sent[0]?.['id'], ok: true, value: { method: 'navigate' } });

    await expect(pending).rejects.toThrow(/malformed/);
  });

  it('rejects the in-flight call and later calls when main restarts', async () => {
    const { port, close } = fakePort();
    const browser = createBrowserBridge(port);

    const pending = browser.call({ method: 'navigate', url: 'https://example.com' });
    close();

    await expect(pending).rejects.toThrow(/closed/);
    await expect(browser.call({ method: 'state' })).rejects.toThrow(/closed/);
  });

  it('dispatches state and takeover notifications until unsubscribed', () => {
    const { port, deliver } = fakePort();
    const browser = createBrowserBridge(port);
    const states: BrowserState[] = [];
    const takeovers: boolean[] = [];
    const unsubscribe = browser.onState((state) => states.push(state));
    browser.onTakeover((active) => takeovers.push(active));

    deliver({ type: 'browser.state', state: STATE });
    deliver({ type: 'browser.takeover', active: true });
    unsubscribe();
    deliver({ type: 'browser.state', state: { ...STATE, title: 'Second' } });

    expect(states).toEqual([STATE]);
    expect(takeovers).toEqual([true]);
  });

  it('reports unavailable without a port', async () => {
    const browser = createBrowserBridge(undefined);

    expect(browser.available).toBe(false);
    await expect(browser.call({ method: 'state' })).rejects.toThrow(/unavailable/);
  });
});

describe('takeover lease', () => {
  it('refuses agent calls while the user owns the page and clears on release', async () => {
    const fake = fakePort();
    const browser = createBrowserBridge(fake.port);
    const seen: boolean[] = [];
    browser.onTakeover((active) => seen.push(active));

    browser.setTakeover(true);
    expect(browser.isTakenOver()).toBe(true);
    await expect(browser.call({ method: 'state' })).rejects.toThrow(TAKEOVER_MESSAGE);

    browser.setTakeover(false);
    expect(browser.isTakenOver()).toBe(false);
    expect(seen).toEqual([true, false]);
    browser.dispose();
  });

  it('takes the lease from the view notification and clears it on dispose', () => {
    const fake = fakePort();
    const browser = createBrowserBridge(fake.port);
    fake.deliver({ type: 'browser.takeover', active: true });
    expect(browser.isTakenOver()).toBe(true);
    browser.dispose();
    expect(browser.isTakenOver()).toBe(false);
  });
});

describe('ref map lifetime', () => {
  it('forgets refs when the page navigates and on dispose', async () => {
    const fake = fakePort();
    const browser = createBrowserBridge(fake.port);

    const snapshot = browser.call({ method: 'read', action: 'snapshot' });
    const snapshotId = fake.sent.at(-1)?.['id'];
    fake.deliver({
      id: snapshotId,
      ok: true,
      value: {
        method: 'read',
        action: 'snapshot',
        data: {
          action: 'snapshot',
          url: 'https://example.com/',
          title: 'Example',
          nodes: [{ role: 'button', name: 'Send', submit: true, backendId: 9, frameId: 'MAIN' }],
          truncated: false,
        },
      },
    });
    await snapshot;
    expect(browserRefRegistry.risk(1)).toBe('risky');
    expect(browserRefRegistry.entry(1)).toMatchObject({
      backendId: 9,
      frameId: 'MAIN',
      submit: true,
    });

    const navigate = browser.call({ method: 'navigate', url: 'https://example.com/next' });
    const navigateId = fake.sent.at(-1)?.['id'];
    fake.deliver({
      id: navigateId,
      ok: true,
      value: { method: 'navigate', url: 'https://example.com/next', title: 'Next' },
    });
    await navigate;
    expect(browserRefRegistry.risk(1)).toBe('unknown');

    browserRefRegistry.remember([
      { ref: 1, role: 'button', name: 'Send', submit: false, password: false, form: false },
    ]);
    browser.dispose();
    expect(browserRefRegistry.risk(1)).toBe('unknown');
  });

  it('marks every ref risky and unclassified when the snapshot is unclassified', async () => {
    const fake = fakePort();
    const browser = createBrowserBridge(fake.port);
    const snapshot = browser.call({ method: 'read', action: 'snapshot' });
    const id = fake.sent.at(-1)?.['id'];
    fake.deliver({
      id,
      ok: true,
      value: {
        method: 'read',
        action: 'snapshot',
        data: {
          action: 'snapshot',
          url: 'https://example.com/',
          title: 'Example',
          nodes: [{ role: 'button', name: 'Send', backendId: 9 }],
          truncated: false,
          unclassified: true,
        },
      },
    });
    await snapshot;
    expect(browserRefRegistry.entry(1)).toMatchObject({
      backendId: 9,
      submit: true,
      password: true,
      form: true,
      unclassified: true,
    });
    browser.dispose();
  });
});

describe('state-driven reset', () => {
  it('forgets refs when the reported page URL changes', async () => {
    const fake = fakePort();
    const browser = createBrowserBridge(fake.port);
    const snapshot = browser.call({ method: 'read', action: 'snapshot' });
    const id = fake.sent.at(-1)?.['id'];
    fake.deliver({
      id,
      ok: true,
      value: {
        method: 'read',
        action: 'snapshot',
        data: {
          action: 'snapshot',
          url: 'https://a/',
          title: 'A',
          nodes: [{ role: 'button', name: 'Send', submit: true }],
          truncated: false,
        },
      },
    });
    await snapshot;
    expect(browserRefRegistry.risk(1)).toBe('risky');

    const state = (url: string) => ({
      type: 'browser.state',
      state: { url, title: url, loading: false, canGoBack: true, canGoForward: false },
    });
    fake.deliver(state('https://a/'));
    expect(browserRefRegistry.risk(1)).toBe('risky');

    fake.deliver(state('https://a/next'));
    expect(browserRefRegistry.risk(1)).toBe('unknown');
    browser.dispose();
  });
});
