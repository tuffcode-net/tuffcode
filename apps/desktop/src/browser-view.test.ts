import { beforeEach, describe, expect, it, vi } from 'vitest';
import { browserNavigationDecision, createBrowserView, sendCdp } from './browser-view';
import type { BrowserPolicyState } from './bridge';

vi.mock('electron', () => ({ WebContentsView: vi.fn() }));

const NOW = Date.parse('2026-11-29T10:00:00.000Z');
const publicLookup = async () => ['93.184.216.34'];
const lanLookup = async () => ['192.168.1.10'];

function policy(overrides: Partial<BrowserPolicyState> = {}): BrowserPolicyState {
  return { allowedOrigins: [], deniedOrigins: [], approvals: [], ...overrides };
}

function approval(origin: string, expiresAt: string) {
  return { origin, expiresAt };
}

describe('browserNavigationDecision', () => {
  it('allows public origins and refuses non-http schemes', async () => {
    await expect(
      browserNavigationDecision('https://example.com/docs', policy(), publicLookup, NOW),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision('mailto:dev@example.com', policy(), publicLookup, NOW),
    ).resolves.toBe('deny');
    await expect(
      browserNavigationDecision('file:///etc/passwd', policy(), publicLookup, NOW),
    ).resolves.toBe('deny');
  });

  it('needs approval for loopback, RFC1918 and link-local origins', async () => {
    for (const url of [
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://10.1.2.3/',
      'http://192.168.1.20:8080/',
      'http://169.254.10.10/',
      'http://[::1]:4310/',
    ]) {
      await expect(browserNavigationDecision(url, policy(), publicLookup, NOW), url).resolves.toBe(
        'approve',
      );
    }
  });

  it('treats a public name that resolves into the LAN as private', async () => {
    await expect(
      browserNavigationDecision('http://lan.example.com/', policy(), lanLookup, NOW),
    ).resolves.toBe('approve');
    await expect(
      browserNavigationDecision('http://lan.example.com/', policy(), publicLookup, NOW),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://lan.example.com/',
        policy(),
        async () => {
          throw new Error('resolver down');
        },
        NOW,
      ),
    ).resolves.toBe('approve');
  });

  it('lets the allow list through and the deny list wins over it', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ allowedOrigins: ['http://localhost:5173'] }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({
          allowedOrigins: ['http://localhost:5173'],
          deniedOrigins: ['http://localhost:5173'],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('deny');
  });

  it('honours a live remembered approval and ignores an expired one', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({
          approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ approvals: [approval('http://localhost:5173', new Date(NOW).toISOString())] }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('approve');
  });

  it('matches the exact origin, so another port still needs approval', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:8080',
        policy({
          approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('approve');
  });
});

/**
 * The desktop's own origin policy runs on every navigation, including one the server
 * already approved. A stale server, or a bug in the mode-aware rule, must not reach an
 * origin the desktop's deny list refuses.
 *
 * The Electron mock is hoisted so the module under test receives a `WebContentsView`
 * whose instance owns a fake `webContents`, which is what the host reads.
 */
const electronMock = vi.hoisted(() => ({ loads: [] as string[] }));

vi.mock('electron', () => {
  function MockWebContentsView(this: Record<string, unknown>) {
    this['webContents'] = {
      loadURL: async (url: string) => {
        electronMock.loads.push(url);
      },
      getURL: () => '',
      getTitle: () => '',
      isLoading: () => false,
      canGoBack: () => false,
      canGoForward: () => false,
      executeJavaScript: async () => null,
      on: () => undefined,
      session: {
        webRequest: { onBeforeRequest: () => undefined, onCompleted: () => undefined },
        on: () => undefined,
        setPermissionRequestHandler: () => undefined,
        clearStorageData: async () => undefined,
      },
      setWindowOpenHandler: () => undefined,
      close: () => undefined,
      debugger: {
        isAttached: () => false,
        attach: () => undefined,
        detach: () => undefined,
        sendCommand: async () => ({}),
      },
    };
    this['setBounds'] = () => undefined;
    this['setVisible'] = () => undefined;
  }
  return { WebContentsView: MockWebContentsView };
});

describe('createBrowserView navigation', () => {
  beforeEach(() => {
    electronMock.loads.length = 0;
  });

  const window = {
    isDestroyed: () => false,
    contentView: { addChildView: () => undefined, removeChildView: () => undefined },
  };

  function build(deniedOrigins: string[]): {
    view: ReturnType<typeof createBrowserView>;
    denied: string[];
  } {
    const denied: string[] = [];
    const view = createBrowserView({
      window: window as never,
      policy: () => policy({ deniedOrigins }),
      onDenied: (reason) => denied.push(reason),
      onApproval: () => undefined,
    });
    return { view, denied };
  }

  it('refuses a denied origin even when the navigation is marked approved', async () => {
    const { view, denied } = build(['http://127.0.0.1:34709']);
    // The server's mode-aware rule answered `allow`, so this arrives approved. The
    // desktop's deny list still wins, and the page is never loaded.
    await expect(
      view.page().loadURL('http://127.0.0.1:34709/form', { approved: true }),
    ).rejects.toThrow('navigation denied for http://127.0.0.1:34709');
    expect(denied).toEqual(['origin is denied: http://127.0.0.1:34709']);
    expect(electronMock.loads).toEqual([]);
  });

  it('loads an approved navigation without raising a second card', async () => {
    const approvals: string[] = [];
    const view = createBrowserView({
      window: window as never,
      policy: () => policy(),
      onDenied: () => undefined,
      onApproval: (request) => approvals.push(request.origin),
    });
    await view.page().loadURL('https://example.test/docs', { approved: true });
    expect(approvals).toEqual([]);
    expect(electronMock.loads).toEqual(['https://example.test/docs']);
  });
});

function fakeCdpTarget(attached: boolean, attachThrows = false) {
  const detach = vi.fn();
  const sent: string[] = [];
  return {
    detach,
    sent,
    target: {
      isAttached: () => attached,
      attach: () => {
        if (attachThrows) throw new Error('DevTools is holding the target');
      },
      detach,
      sendCommand: async (method: string) => {
        sent.push(method);
        return { ok: method };
      },
    },
  };
}

describe('sendCdp', () => {
  it('sends without attaching when the debugger is already attached', async () => {
    const fake = fakeCdpTarget(true);
    await expect(sendCdp(fake.target, 'Page.reload')).resolves.toEqual({ ok: 'Page.reload' });
    expect(fake.sent).toEqual(['Page.reload']);
  });

  it('refuses with a close-DevTools reason when attach is held, without detaching', async () => {
    const fake = fakeCdpTarget(false, true);
    await expect(sendCdp(fake.target, 'Page.reload')).rejects.toThrow(
      'close DevTools to let the agent drive this page',
    );
    expect(fake.detach).not.toHaveBeenCalled();
    expect(fake.sent).toEqual([]);
  });
});
