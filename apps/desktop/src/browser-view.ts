import { lookup } from 'node:dns/promises';
import { WebContentsView, type BrowserWindow } from 'electron';
import {
  BROWSER_APPROVAL_TTL_MS,
  activeApprovals,
  isPrivateDestination,
  originOf,
  type BrowserHostLookup,
} from '@tuffcode/shared';
import type { PermissionMode } from '@tuffcode/contracts';
import { viewport } from './browser-cdp';
import type {
  BrowserApprovalDecision,
  BrowserApprovalRequest,
  BrowserConsoleEntry,
  BrowserPage,
  BrowserPageEvent,
  BrowserPolicyState,
  BrowserRequestEntry,
  BrowserViewBounds,
  BrowserViewState,
} from './bridge';

/**
 * The protocol channel for the page. Electron detaches its debugger when DevTools
 * opens, and `attach` throws while DevTools holds the target, so the agent refuses
 * with a reason that names the fix instead of a raw protocol error. DevTools is the
 * user's session: the agent never detaches or closes it behind them.
 */
export async function sendCdp(
  target: {
    isAttached(): boolean;
    attach(version?: string): void;
    detach(): void;
    sendCommand(method: string, params?: unknown): Promise<unknown>;
  },
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  if (!target.isAttached()) {
    try {
      target.attach('1.3');
    } catch {
      throw new Error('close DevTools to let the agent drive this page');
    }
  }
  return target.sendCommand(method, params ?? {});
}

/** `Page.captureScreenshot` answers `{ data }`; anything else is an empty capture. */
function readScreenshot(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('data' in value)) return null;
  const data: unknown = value.data;
  return typeof data === 'string' ? data : null;
}

const systemLookup: BrowserHostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * The native browser dock. A `WebContentsView` paints above renderer content, so this
 * host owns visibility: the pane reports its bounds in DIPs, and any open app overlay
 * hides the view until the overlay closes. The page lives in its own partition with
 * no preload, sandbox and context isolation on, and node off; a page that refuses
 * framing (`X-Frame-Options: DENY`) still loads here because nothing frames it.
 */
export const BROWSER_PARTITION = 'persist:tuffcode-browser';

/**
 * The desktop's private-host rule for one navigation. It mirrors the server policy
 * (`packages/server/src/browser/policy.ts`): the agent's permission mode is carried on
 * each navigate call, so in full auto a private origin (localhost, the LAN) is allowed
 * without the approval card. The deny list wins, the allow list skips the private check,
 * and a live remembered approval counts as allowed; the other modes still ask.
 */
export async function browserNavigationDecision(
  url: string,
  policy: BrowserPolicyState,
  resolve: BrowserHostLookup = systemLookup,
  now: number = Date.now(),
  mode: PermissionMode = 'ask',
): Promise<'allow' | 'deny' | 'approve'> {
  const origin = originOf(url);
  if (origin === null) return 'deny';
  if (policy.deniedOrigins.includes(origin)) return 'deny';
  if (policy.allowedOrigins.includes(origin)) return 'allow';
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return 'deny';
  }
  if (!(await isPrivateDestination(host, resolve))) return 'allow';
  if (mode === 'full-auto') return 'allow';
  return activeApprovals(policy.approvals, now).some((entry) => entry.origin === origin)
    ? 'allow'
    : 'approve';
}

export interface BrowserViewHostOptions {
  window: BrowserWindow;
  /** The pane shows a banner with this text, so a denial is never silent. */
  onDenied?(reason: string): void;
  /** A private navigation needs the pane's approval card. */
  onApproval?(request: BrowserApprovalRequest): void;
  /** Fresh policy from the settings store; read at decision time so it cannot go stale. */
  policy?(): BrowserPolicyState;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

export interface BrowserViewHost {
  /** The page the agent bridge (#151) drives; same view, same partition. */
  page(): BrowserPage;
  /** The pane's own navigation: a private origin the user typed is allowed. */
  navigateAsUser(url: string): Promise<void>;
  /** The pane answers an approval card. */
  decideApproval(
    origin: string,
    decision: BrowserApprovalDecision,
    remember: boolean,
  ): Promise<void>;
  /** Empties cookies in the dedicated partition. */
  clearCookies(): Promise<void>;
  setBounds(bounds: BrowserViewBounds | null): void;
  setObscured(obscured: boolean): void;
  openDevTools(): void;
  state(): BrowserViewState;
  dispose(): void;
}

export function createBrowserView(options: BrowserViewHostOptions): BrowserViewHost {
  const view = new WebContentsView({
    webPreferences: {
      partition: BROWSER_PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  const contents = view.webContents;
  const consoleEntries: BrowserConsoleEntry[] = [];
  const requestEntries: BrowserRequestEntry[] = [];
  // Console levels arrive as an index in older Electron and as a details object in newer.
  (contents as unknown as { on(name: string, handler: (...args: unknown[]) => void): void }).on(
    'console-message',
    (...args: unknown[]) => {
      const levels = ['verbose', 'info', 'warning', 'error'];
      let level = 'log';
      let message = '';
      if (typeof args[1] === 'number') {
        level = levels[args[1]] ?? 'log';
        message = String(args[2] ?? '');
      } else if (typeof args[0] === 'object' && args[0] !== null) {
        const details = args[0] as Record<string, unknown>;
        const raw = details['level'];
        level = typeof raw === 'number' ? (levels[raw] ?? 'log') : String(raw ?? 'log');
        message = String(details['message'] ?? '');
      }
      consoleEntries.push({ level, text: message.slice(0, 500) });
      if (consoleEntries.length > 40) consoleEntries.shift();
    },
  );
  contents.session.webRequest.onCompleted({ urls: ['*://*/*'] }, (details) => {
    requestEntries.push({
      method: details.method,
      url: details.url.slice(0, 300),
      status: details.statusCode,
    });
    if (requestEntries.length > 40) requestEntries.shift();
  });
  options.window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  view.setVisible(false);

  let bounds: BrowserViewBounds | null = null;
  let obscured = false;
  let denial: string | null = null;
  let disposed = false;
  let policy: BrowserPolicyState = { allowedOrigins: [], deniedOrigins: [], approvals: [] };
  let pending: BrowserApprovalRequest | null = null;

  function deny(reason: string): void {
    denial = reason;
    options.logger?.warn('browser view denied a request', { reason });
    options.onDenied?.(reason);
  }

  /** The settings policy is read at decision time, merged with in-memory approvals. */
  function currentPolicy(): BrowserPolicyState {
    const base = options.policy?.() ?? policy;
    const approvals = [...base.approvals];
    for (const entry of policy.approvals) {
      if (!approvals.some((approval) => approval.origin === entry.origin)) {
        approvals.push(entry);
      }
    }
    return {
      allowedOrigins: [...new Set([...base.allowedOrigins, ...policy.allowedOrigins])],
      deniedOrigins: [...new Set([...base.deniedOrigins, ...policy.deniedOrigins])],
      approvals,
    };
  }

  /** The private-host rule for one URL: the deny list wins, then the allow list. */
  async function decide(url: string, mode?: PermissionMode): Promise<'allow' | 'deny' | 'approve'> {
    return browserNavigationDecision(url, currentPolicy(), systemLookup, Date.now(), mode ?? 'ask');
  }

  /** URLs the pane's URL bar asked for, allowed once; a redirect target is not one. */
  const userUrls = new Set<string>();
  /** A one-off approval is session-only and short, so the retry cannot be blocked. */
  const ONE_OFF_APPROVAL_MS = 5 * 60 * 1000;

  // The mode of the in-flight agent navigation, remembered so a redirect that follows it
  // is graded the same way. It is reset to the default once the load settles, so a later
  // navigation in a different mode cannot inherit a stale full-auto from this one.
  let pendingAgentMode: PermissionMode = 'ask';

  /**
   * One navigation. `userInitiated` is the pane's URL bar (the user typed the origin);
   * `approved` is the server's mode-aware origin policy answering `allow` for an agent
   * navigation, so the initial URL is not asked about twice; `mode` grades the
   * redirects that follow during this load, which only the desktop observes.
   * Every navigation consumes the one-shot entry the request listener reads, so
   * the private-host rule still applies to every later redirect and link click.
   */
  async function navigate(
    url: string,
    access: { userInitiated?: boolean; approved?: boolean; mode?: PermissionMode } = {},
  ): Promise<void> {
    const origin = originOf(url);
    if (origin === null) {
      deny(`only http and https addresses are allowed: ${url}`);
      throw new Error('only http and https addresses are allowed');
    }
    // The mode is carried per call; when the server omits it, fail closed to ask rather
    // than guessing from a previous navigation. The deny list is always authoritative,
    // including for a server-approved navigation: the server can be stale, and this is
    // the desktop's own last line of defence. `approved` only downgrades an `approve`
    // answer for this initial URL, never a `deny`.
    const effectiveMode = access.userInitiated === true ? 'ask' : (access.mode ?? 'ask');
    pendingAgentMode = effectiveMode;
    try {
      const decision = await decide(url, effectiveMode);
      if (decision === 'deny') {
        deny(`origin is denied: ${origin}`);
        throw new Error(`navigation denied for ${origin}`);
      }
      if (decision === 'approve' && access.userInitiated !== true && access.approved !== true) {
        pending = { origin, url };
        options.onApproval?.({ origin, url });
        throw new Error(`approval required for ${origin}`);
      }
      // The request listener consumes this once, so the retry cannot be blocked.
      userUrls.add(url);
      await contents.loadURL(url);
    } finally {
      // The navigation is over, refused or settled; the remembered mode must not
      // apply to the next request, or a later turn in another mode inherits it.
      pendingAgentMode = 'ask';
    }
  }

  // Every main-frame request passes here, so a server redirect into the private network
  // is gated the same way as a typed URL or a link click.
  contents.session.webRequest.onBeforeRequest(
    { urls: ['*://*/*'], types: ['mainFrame'] },
    (details, callback) => {
      const url = details.url;
      if (userUrls.delete(url)) {
        callback({});
        return;
      }
      const origin = originOf(url);
      void decide(url, pendingAgentMode)
        .then((decision) => {
          if (decision === 'allow') {
            callback({});
            return;
          }
          callback({ cancel: true });
          if (decision === 'deny') {
            deny(`origin is denied: ${origin ?? url}`);
            return;
          }
          pending = { origin: origin ?? url, url };
          options.onApproval?.({ origin: origin ?? url, url });
        })
        .catch(() => {
          callback({ cancel: true });
          deny(`could not evaluate the browser origin: ${url}`);
        });
    },
  );

  // Non-http schemes never reach the request listener; deny them with a reason.
  contents.on('will-navigate', (event, url) => {
    if (!/^https?:/i.test(url)) {
      event.preventDefault();
      deny(`only http and https pages are allowed: ${url}`);
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    deny(`window.open is blocked: ${url}`);
    return { action: 'deny' };
  });
  // Downloads and every permission prompt are blocked in this dedicated partition.
  contents.session.on('will-download', (event) => {
    event.preventDefault();
    deny('downloads are blocked in the browser dock');
  });
  contents.session.setPermissionRequestHandler((_contents, permission, callback) => {
    deny(`permission request is blocked: ${permission}`);
    callback(false);
  });

  function apply(): void {
    if (disposed) return;
    const visible =
      bounds !== null &&
      !obscured &&
      bounds.width > 0 &&
      bounds.height > 0 &&
      !options.window.isDestroyed();
    if (bounds !== null) {
      // The renderer reports CSS pixels, which are DIPs; this is the single conversion.
      view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
    }
    view.setVisible(visible);
  }

  function on(event: BrowserPageEvent, listener: () => void): void {
    const events = contents as unknown as { on(name: string, handler: () => void): void };
    events.on(event, listener);
  }

  const page: BrowserPage = {
    loadURL: (url, access) =>
      navigate(url, { approved: access?.approved === true, mode: access?.mode }),
    getURL: () => contents.getURL(),
    getTitle: () => contents.getTitle(),
    isLoading: () => contents.isLoading(),
    canGoBack: () => contents.canGoBack(),
    canGoForward: () => contents.canGoForward(),
    on,
    cdp: () => ({
      sendCommand: (method, params) =>
        sendCdp(contents.debugger, method, params) as Promise<unknown>,
    }),
    capture: async () => {
      // The protocol capture is a PNG of the visible viewport, so the model sees what
      // the user sees. It never becomes a file and never reaches the log.
      const shot = await sendCdp(contents.debugger, 'Page.captureScreenshot', { format: 'png' });
      const data = readScreenshot(shot);
      // The size is descriptive only, so a failed layout read must not lose the shot.
      const size = await viewport({
        sendCommand: (method, params) =>
          sendCdp(contents.debugger, method, params) as Promise<unknown>,
      }).catch(() => null);
      return {
        data: data ?? '',
        mediaType: 'image/png',
        width: size?.width ?? 0,
        height: size?.height ?? 0,
      };
    },
    consoleEntries: () => [...consoleEntries],
    requestEntries: () => [...requestEntries],
    destroy: () => {
      if (!disposed) {
        disposed = true;
        try {
          if (contents.debugger.isAttached()) contents.debugger.detach();
        } catch {
          // A destroyed contents has no debugger left to detach.
        }
        contents.close();
      }
    },
  };

  async function decideApproval(
    origin: string,
    decision: BrowserApprovalDecision,
    remember: boolean,
  ): Promise<void> {
    const request = pending;
    if (request === null || request.origin !== origin) return;
    pending = null;
    if (decision === 'deny') {
      policy = {
        ...policy,
        deniedOrigins: policy.deniedOrigins.includes(origin)
          ? policy.deniedOrigins
          : [...policy.deniedOrigins, origin],
      };
      deny(`origin denied by the user: ${origin}`);
      return;
    }
    const ttl = remember ? BROWSER_APPROVAL_TTL_MS : ONE_OFF_APPROVAL_MS;
    const expiresAt = new Date(Date.now() + ttl).toISOString();
    policy = {
      ...policy,
      approvals: [
        ...policy.approvals.filter((entry) => entry.origin !== origin),
        { origin, expiresAt },
      ],
    };
    await contents.loadURL(request.url);
  }

  return {
    page: () => page,
    navigateAsUser: (url) => navigate(url, { userInitiated: true }),
    decideApproval,
    clearCookies: () => contents.session.clearStorageData({ storages: ['cookies'] }),
    setBounds: (next) => {
      bounds = next;
      apply();
    },
    setObscured: (next) => {
      obscured = next;
      apply();
    },
    openDevTools: () => {
      if (!disposed) contents.openDevTools({ mode: 'detach' });
    },
    state: () => ({
      visible: bounds !== null && !obscured && bounds.width > 0 && bounds.height > 0,
      obscured,
      bounds,
      pageUrl: disposed ? '' : contents.getURL(),
      pageTitle: disposed ? '' : contents.getTitle(),
      denial,
      approval: pending,
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        view.setVisible(false);
        if (!options.window.isDestroyed()) options.window.contentView.removeChildView(view);
      } catch {
        // The window is already gone; the contents below is all that is left to close.
      }
      try {
        contents.close();
      } catch {
        // A destroyed webContents has nothing to close.
      }
    },
  };
}
