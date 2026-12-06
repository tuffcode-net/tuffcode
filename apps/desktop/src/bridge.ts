import type { Logger } from '@tuffcode/shared';
// This module is bundled into the sandboxed preload, so it must not import a workspace
// package at runtime: a preload cannot resolve node_modules. Types only, which erase.
import type { SecretStore, SecretsStatus } from './secrets';

export type { SecretsMode, SecretsStatus } from './secrets';

/** The thread's permission mode, mirroring `PermissionMode` in @tuffcode/contracts. */
export type PermissionMode = 'read-only' | 'ask' | 'accept-edits' | 'full-auto';

export interface BootstrapInfo {
  port: number;
  token: string;
  version: string;
  platform: string;
  home: string;
  /** What Electron reports about secret storage; the renderer renders it verbatim. */
  secrets: SecretsStatus;
}

/**
 * The `getBootstrap` answer. Port, token and version come from boot, but the
 * secret-storage status is the one read now, so unlocking the keyring clears the
 * Settings banner without a restart. A null status keeps the boot value.
 */
export function bootstrapWithLiveSecrets(
  info: BootstrapInfo,
  status: SecretsStatus | null,
): BootstrapInfo {
  return status === null ? info : { ...info, secrets: status };
}

export type Theme = 'dark' | 'light' | 'system';

export type UpdateStatus = 'available' | 'current' | 'unavailable' | 'error';

/** Result of one update check requested from the renderer. */
export interface UpdateCheckOutcome {
  status: UpdateStatus;
  version: string | null;
  detail: string;
  checkedAt: string;
}

/** A desktop notification; `route` is where a click takes the window. */
export interface NotifyRequest {
  title: string;
  body: string;
  route?: string;
  silent?: boolean;
}

/**
 * What the renderer reports for the tray. Ids and booleans only: the tray never needs a
 * path, a URL or a secret, and the main process resolves the pairing link itself.
 */
export interface TrayReport {
  runningThreadIds: string[];
  keepInTray: boolean;
  remoteEnabled: boolean;
  awaitingApproval: boolean;
}

/** The options one notification is constructed with. */
export interface NotificationShowOptions {
  title: string;
  body: string;
  silent: boolean;
}

/** The Electron surface needed to deliver one notification; faked in tests. */
export interface NotificationDelivery {
  isSupported(): boolean;
  /**
   * Constructs the notification, wires its click to `route`, shows it, and resolves once
   * the daemon reports `show` or `failed`. The implementation must keep the object alive
   * until `close` or `click`, because the libnotify action handler dies with it.
   */
  show(
    options: NotificationShowOptions,
    route: string | undefined,
  ): Promise<NotificationShowOutcome>;
}

/** What the daemon said about one notification. */
export interface NotificationShowOutcome {
  shown: boolean;
  error?: string;
}

/**
 * What actually happened to a test notification. `shown` means the daemon emitted its
 * show event; it does not mean the user saw a banner, because Windows Focus Assist and
 * quiet hours can still suppress it. A missing or failing daemon resolves `shown: false`
 * with its error.
 */
export interface NotifyTestResult {
  supported: boolean;
  shown: boolean;
  error?: string;
}

export interface PickFileRequest {
  title?: string;
  /** Extensions without the dot, for example ['zip', 'skill', 'md']. */
  extensions: string[];
}

export interface BrowserViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the main process reports about the native view; no page content. */
export interface BrowserViewState {
  visible: boolean;
  obscured: boolean;
  bounds: BrowserViewBounds | null;
  /** The last denied window.open or permission request, for the pane's banner. */
  denial: string | null;
  /** A private navigation waiting on the approval card, if any. */
  approval: BrowserApprovalRequest | null;
}

/** One remembered browser-origin approval; expiry is an ISO timestamp. */
export interface BrowserPolicyApproval {
  origin: string;
  expiresAt: string;
}

/** The renderer's browser policy report: allow and deny lists plus remembered approvals. */
export interface BrowserPolicyState {
  allowedOrigins: string[];
  deniedOrigins: string[];
  approvals: BrowserPolicyApproval[];
}

/** A private navigation waiting on the pane's approval card. */
export interface BrowserApprovalRequest {
  origin: string;
  url: string;
}

export type BrowserApprovalDecision = 'allow' | 'deny';

/** The renderer surface for the native browser view (desktop preload only). */
export interface BrowserViewBridge {
  navigate(url: string): void;
  setBounds(bounds: BrowserViewBounds): void;
  /** True while an app overlay covers the dock, so the native view hides. */
  setObscured(obscured: boolean): void;
  openDevTools(): void;
  getState(): Promise<BrowserViewState | null>;
  onDenied(callback: (denial: string) => void): () => void;
  /** The pane answers an approval card; `remember` keeps it until it expires. */
  decideApproval(origin: string, decision: BrowserApprovalDecision, remember: boolean): void;
  /** Empties cookies in the dedicated browser partition. */
  clearCookies(): Promise<void>;
  /** Fires when a private navigation needs the approval card. */
  onApproval(callback: (request: BrowserApprovalRequest) => void): () => void;
}

/** The only surface exposed to the renderer through the preload bridge (spec section 10). */
export interface TuffcodeBridge {
  getBootstrap(): Promise<BootstrapInfo>;
  pickFolder(): Promise<string | null>;
  pickFile(request: PickFileRequest): Promise<string | null>;
  /** The filesystem path behind a picked or dropped File; Electron 32 removed `File.path`. */
  getPathForFile(file: File): string;
  onMenuAction(callback: (action: string) => void): () => void;
  /** Paints the native chrome for a base scheme; the renderer owns the palette. */
  setTheme(kind: 'dark' | 'light'): void;
  /**
   * Fires when the OS theme flips while the preference is `system`, after the native
   * chrome has been repainted. The renderer re-resolves its palette from this.
   */
  onSystemThemeChange(callback: (theme: 'dark' | 'light') => void): () => void;
  checkForUpdates(): Promise<UpdateCheckOutcome>;
  notify(request: NotifyRequest): void;
  notifyTest(request: NotifyRequest): Promise<NotifyTestResult>;
  setKeepAwake(on: boolean): void;
  openExternal(url: string): void;
  /** Caption controls for frameless windows; each resolves once the window changed. */
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  /** Tray state from the renderer; ids and booleans only, never paths or secrets. */
  reportTrayState(report: TrayReport): void;
  /** Main asks the renderer to interrupt every running turn. */
  onTrayStopAll(callback: (threadIds: string[]) => void): () => void;
  /** Absent in a browser tab and on a paired phone; the pane falls back to an iframe. */
  browserView?: BrowserViewBridge;
}

export const BOOTSTRAP_CHANNEL = 'bootstrap:get';
export const CHECK_UPDATES_CHANNEL = 'updates:check';
export const PICK_FOLDER_CHANNEL = 'dialog:pick-folder';
export const MENU_ACTION_CHANNEL = 'menu:action';
export const SET_THEME_CHANNEL = 'theme:set';
export const SYSTEM_THEME_CHANNEL = 'theme:system-changed';
export const NOTIFY_CHANNEL = 'notify:show';
export const NOTIFY_TEST_CHANNEL = 'notify:test';
export const KEEP_AWAKE_CHANNEL = 'power:keep-awake';
export const OPEN_EXTERNAL_CHANNEL = 'shell:open-external';
export const PICK_FILE_CHANNEL = 'dialog:pick-file';
export const WINDOW_MINIMIZE_CHANNEL = 'window:minimize';
export const WINDOW_TOGGLE_MAXIMIZE_CHANNEL = 'window:toggle-maximize';
export const WINDOW_CLOSE_CHANNEL = 'window:close';
export const TRAY_STATE_CHANNEL = 'tray:state';
export const TRAY_STOP_ALL_CHANNEL = 'tray:stop-all';
export const BROWSER_VIEW_NAVIGATE_CHANNEL = 'browser-view:navigate';
export const BROWSER_VIEW_BOUNDS_CHANNEL = 'browser-view:bounds';
export const BROWSER_VIEW_OBSCURED_CHANNEL = 'browser-view:obscured';
export const BROWSER_VIEW_DEVTOOLS_CHANNEL = 'browser-view:devtools';
export const BROWSER_VIEW_STATE_CHANNEL = 'browser-view:state';
export const BROWSER_VIEW_DENIED_CHANNEL = 'browser-view:denied';
export const BROWSER_VIEW_DECIDE_CHANNEL = 'browser-view:decide';
export const BROWSER_VIEW_CLEAR_COOKIES_CHANNEL = 'browser-view:clear-cookies';
export const BROWSER_VIEW_APPROVAL_CHANNEL = 'browser-view:approval';

/** Menu action prefix for a notification click: the renderer navigates to the rest. */
export const NAVIGATE_ACTION_PREFIX = 'navigate:';

const ROUTE = /^\/[A-Za-z0-9/_{}$.-]{0,300}$/;

/** The renderer clips to these; anything longer is malformed and dropped. */
const TITLE_LIMIT = 120;
const BODY_LIMIT = 400;

/** Validates what the renderer asked to show; anything malformed is dropped. */
export function parseNotifyRequest(value: unknown): NotifyRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const title = typeof record['title'] === 'string' ? record['title'].trim() : '';
  const body = typeof record['body'] === 'string' ? record['body'].trim() : '';
  if (title.length === 0 || title.length > TITLE_LIMIT || body.length > BODY_LIMIT) return null;
  const route =
    typeof record['route'] === 'string' && ROUTE.test(record['route'])
      ? record['route']
      : undefined;
  return {
    title,
    body,
    ...(route === undefined ? {} : { route }),
    silent: record['silent'] === true,
  };
}

/** Thread ids are short and opaque; the tray only needs the list, not anything else. */
const TRAY_THREAD_ID = /^[A-Za-z0-9_-]{1,120}$/;
const MAX_TRAY_RUNS = 200;

/**
 * Validates a tray report from the renderer. Booleans default to false when absent, and
 * a malformed or oversized id list is rejected so the tray menu cannot be flooded.
 */
export function parseTrayReport(value: unknown): TrayReport | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const ids = record['runningThreadIds'];
  if (!Array.isArray(ids) || ids.length > MAX_TRAY_RUNS) return null;
  if (!ids.every((id): id is string => typeof id === 'string' && TRAY_THREAD_ID.test(id))) {
    return null;
  }
  return {
    runningThreadIds: ids,
    keepInTray: record['keepInTray'] === true,
    remoteEnabled: record['remoteEnabled'] === true,
    awaitingApproval: record['awaitingApproval'] === true,
  };
}

/**
 * Delivers one already-validated notification and reports what the daemon did. The click
 * route is forwarded untouched; only `parseNotifyRequest` may produce one.
 */
export async function deliverNotification(
  request: NotifyRequest,
  delivery: NotificationDelivery,
): Promise<NotifyTestResult> {
  if (!delivery.isSupported()) return { supported: false, shown: false };
  try {
    const outcome = await delivery.show(
      { title: request.title, body: request.body, silent: request.silent === true },
      request.route,
    );
    if (outcome.shown) return { supported: true, shown: true };
    return {
      supported: true,
      shown: false,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
  } catch (error) {
    return {
      supported: true,
      shown: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface Retainer<T> {
  /** Keeps `value` alive and returns its id; the oldest entry is evicted past `limit`. */
  retain(value: T): number;
  release(id: number): void;
  size(): number;
}

/**
 * Bounded strong references for native-backed objects. Electron binds a notification's
 * libnotify action handler to the C++ object and disconnects it in the destructor, so a
 * collected Notification drops its click.
 */
export function createRetainer<T>(limit: number): Retainer<T> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('the retainer limit must be a positive integer');
  }
  const entries = new Map<number, T>();
  let nextId = 0;
  return {
    retain(value) {
      nextId += 1;
      entries.set(nextId, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return nextId;
    },
    release(id) {
      entries.delete(id);
    },
    size: () => entries.size,
  };
}

/** Only web links leave the app; file:, javascript: and custom schemes are refused. */
export function isExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function parsePickFileRequest(value: unknown): PickFileRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const raw = Array.isArray(record['extensions']) ? record['extensions'] : [];
  const extensions = raw
    .filter((entry): entry is string => typeof entry === 'string' && /^[A-Za-z0-9]{1,10}$/.test(entry))
    .slice(0, 10);
  if (extensions.length === 0) return null;
  const title = typeof record['title'] === 'string' ? record['title'].slice(0, 80) : undefined;
  return { extensions, ...(title === undefined ? {} : { title }) };
}

export const THEMES: readonly Theme[] = ['dark', 'light', 'system'];

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

/** Requests the server sends over the utilityProcess message port (D12). */
export interface SecretGetRequest {
  id: string;
  type: 'secret.get';
  key: string;
}

export interface SecretSetRequest {
  id: string;
  type: 'secret.set';
  key: string;
  value: string;
}

export type SecretRequest = SecretGetRequest | SecretSetRequest;

/** Replies main sends back to the server. A set reply never carries the value. */
export type SecretReply =
  | { id: string; ok: true; value?: string }
  | { id: string; ok: false; error: string };

export interface SecretBridgeChild {
  postMessage(message: unknown): void;
}

export interface SecretBridgeHost extends SecretBridgeChild {
  on(event: 'message', listener: (message: unknown) => void): void;
}

export type SecretBridgeLogger = Pick<Logger, 'warn'>;

const UNKNOWN_TYPE_ERROR = 'Unknown secret message type.';
const MISSING_KEY_ERROR = 'The secret request is missing its key.';
const MISSING_VALUE_ERROR = 'The secret request is missing its value.';
const GET_FAILED_ERROR = 'The secret could not be read.';
const SET_FAILED_ERROR = 'The secret could not be stored.';
const TIMEOUT_ERROR = 'The secret store did not answer in time. Unlock the keyring and try again.';
const SECRET_TIMEOUT_MS = 15_000;

/** Resolves with `work`, or rejects with the timeout error without blocking the loop. */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    reject(new Error(TIMEOUT_ERROR));
  }, timeoutMs);
  timer.unref();
  void work.then(
    (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    },
  );
  return promise;
}

function failureReply(id: string, error: unknown, fallback: string): SecretReply {
  if (error instanceof Error && error.message === TIMEOUT_ERROR) {
    return { id, ok: false, error: TIMEOUT_ERROR };
  }
  return { id, ok: false, error: fallback };
}

function readId(message: unknown): string | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const { id } = message as Record<string, unknown>;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function unavailableReply(
  id: string,
  secretStore: SecretStore,
  logger: SecretBridgeLogger | undefined,
): SecretReply | null {
  let status: SecretsStatus;
  try {
    status = secretStore.status();
  } catch {
    status = {
      mode: 'unavailable',
      backend: 'unknown',
      encryptionAvailable: false,
      detail: 'Tuffcode cannot store keys because the OS keyring could not be read.',
    };
  }
  if (status.mode === 'safeStorage') return null;
  logger?.warn('refused a secret request because keys cannot be stored', {
    id,
    mode: status.mode,
    backend: status.backend,
  });
  return { id, ok: false, error: status.detail };
}

async function resolveRequest(
  id: string,
  message: Record<string, unknown>,
  secretStore: SecretStore,
  logger: SecretBridgeLogger | undefined,
  timeoutMs: number,
): Promise<SecretReply> {
  const { type } = message;

  if (type === 'secret.get') {
    const { key } = message;
    if (typeof key !== 'string' || key.length === 0) {
      return { id, ok: false, error: MISSING_KEY_ERROR };
    }

    const unavailable = unavailableReply(id, secretStore, logger);
    if (unavailable !== null) return unavailable;

    try {
      const value = await withTimeout(secretStore.getAsync(key), timeoutMs);
      return value === undefined ? { id, ok: true } : { id, ok: true, value };
    } catch (error) {
      logger?.warn('secret read failed', { id, error: errorName(error) });
      return failureReply(id, error, GET_FAILED_ERROR);
    }
  }

  if (type === 'secret.set') {
    const { key, value } = message;
    if (typeof key !== 'string' || key.length === 0) {
      return { id, ok: false, error: MISSING_KEY_ERROR };
    }
    if (typeof value !== 'string') return { id, ok: false, error: MISSING_VALUE_ERROR };

    const unavailable = unavailableReply(id, secretStore, logger);
    if (unavailable !== null) return unavailable;

    try {
      await withTimeout(secretStore.setAsync(key, value), timeoutMs);
      return { id, ok: true };
    } catch (error) {
      logger?.warn('secret write failed', { id, error: errorName(error) });
      return failureReply(id, error, SET_FAILED_ERROR);
    }
  }

  logger?.warn('rejected an unknown secret message type', { id });
  return { id, ok: false, error: UNKNOWN_TYPE_ERROR };
}

/**
 * Handles one message from the server's utilityProcess. Only `secret.get` and `secret.set`
 * are accepted; everything else is answered with `ok: false`. Values are never logged and
 * never echoed back, and no reply is sent for a message that has no usable id.
 */
export async function handleChildMessage(
  child: SecretBridgeChild,
  message: unknown,
  secretStore: SecretStore,
  logger?: SecretBridgeLogger,
  timeoutMs = SECRET_TIMEOUT_MS,
): Promise<SecretReply | null> {
  const id = readId(message);
  if (id === null) {
    logger?.warn('ignored a secret message without a usable id');
    return null;
  }
  // The browser bridge owns its own messages; do not answer them as secret errors.
  if (typeof message === 'object' && message !== null && 'type' in message) {
    if (message.type === 'browser.call') return null;
  }

  const reply = await resolveRequest(
    id,
    message as Record<string, unknown>,
    secretStore,
    logger,
    timeoutMs,
  );
  try {
    // Electron's utilityProcess message port has no targetOrigin; the rule targets window.postMessage.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    child.postMessage(reply);
  } catch (error) {
    logger?.warn('could not reply to the server secret request', { id, error: errorName(error) });
  }
  return reply;
}

/** Routes messages from the spawned server process to the secret bridge. */
export function attachSecretBridge(
  host: SecretBridgeHost,
  secretStore: SecretStore,
  logger?: SecretBridgeLogger,
): void {
  host.on('message', (message) => {
    // The reply is posted when the async store call settles; other messages and IPC
    // keep running while a locked keyring prompt is open.
    void handleChildMessage(host, message, secretStore, logger).catch((error: unknown) => {
      logger?.warn('secret request failed', { error: errorName(error) });
    });
  });
}


/** The page state the browser bridge reports; it never carries page content. */
export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type BrowserReadAction = 'snapshot' | 'console' | 'requests' | 'url';

export interface BrowserSnapshotNode {
  role: string;
  name: string;
  /** A submit control, a credential field or anything inside a form. */
  submit?: boolean;
  password?: boolean;
  form?: boolean;
}

export interface BrowserConsoleEntry {
  level: string;
  text: string;
}

export interface BrowserRequestEntry {
  method: string;
  url: string;
  status: number;
}

export type BrowserReadData =
  | { action: 'snapshot'; url: string; title: string; nodes: BrowserSnapshotNode[]; truncated: boolean }
  | { action: 'console'; entries: BrowserConsoleEntry[]; truncated: boolean }
  | { action: 'requests'; entries: BrowserRequestEntry[]; truncated: boolean }
  | { action: 'url'; url: string; title: string };

export type BrowserActAction = 'click' | 'type' | 'scroll' | 'press';

export type BrowserCall =
  | { method: 'navigate'; url: string; mode?: PermissionMode }
  | { method: 'state' }
  | { method: 'read'; action: BrowserReadAction }
  | {
      method: 'act';
      action: BrowserActAction;
      ref: number;
      role: string;
      name: string;
      text?: string;
      key?: string;
    };

export type BrowserCallResult =
  | { method: 'navigate'; url: string; title: string }
  | { method: 'state'; state: BrowserState }
  | { method: 'read'; action: BrowserReadAction; data: BrowserReadData }
  | { method: 'act'; action: BrowserActAction; ref: number; role: string; name: string };

export type BrowserReply =
  | { id: string; type?: 'browser.reply'; ok: true; value: BrowserCallResult }
  | { id: string; type?: 'browser.reply'; ok: false; error: string };

export type BrowserPageEvent =
  | 'did-start-loading'
  | 'did-stop-loading'
  | 'did-navigate'
  | 'did-navigate-in-page'
  | 'page-title-updated';

/** The Electron surface the bridge drives; a hidden BrowserWindow in production. */
export interface BrowserPage {
  loadURL(url: string, mode?: PermissionMode): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  canGoBack(): boolean;
  canGoForward(): boolean;
  on(event: BrowserPageEvent, listener: () => void): void;
  /** Runs one read-only script in the page and returns its JSON-safe value. */
  evaluate(script: string): Promise<unknown>;
  /** Recent console messages, already bounded by the page adapter. */
  consoleEntries(): BrowserConsoleEntry[];
  /** Recent network completions, already bounded by the page adapter. */
  requestEntries(): BrowserRequestEntry[];
  destroy(): void;
}

export interface BrowserHostOptions {
  /** Creates the hidden page on the first call, so an unused browser costs nothing. */
  createPage(): BrowserPage;
  notify(message: unknown): void;
  logger?: SecretBridgeLogger;
}

export interface BrowserHost {
  /** The view slice (#67) calls this when the user takes the page over or gives it back. */
  takeover(active: boolean): void;
  dispose(): void;
}

const UNSUPPORTED_CALL_ERROR = 'Unsupported browser call.';
const BROWSER_CALL_FAILED_ERROR = 'The browser call failed.';

/** Bounds arrive from the renderer as CSS pixels, which are DIPs; round once here. */
export function parseBrowserViewBounds(value: unknown): BrowserViewBounds | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const x = record['x'];
  const y = record['y'];
  const width = record['width'];
  const height = record['height'];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
  };
}

const BROWSER_ORIGIN = /^https?:\/\/[^\s/]{1,300}$/i;

function parseOriginList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const origins: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !BROWSER_ORIGIN.test(entry)) return null;
    origins.push(entry.toLowerCase());
  }
  return origins;
}

/** Validates the settings' browser policy; unknown fields are dropped. */
export function parseBrowserPolicy(value: unknown): BrowserPolicyState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allowedOrigins = parseOriginList(record['allowedOrigins']);
  const deniedOrigins = parseOriginList(record['deniedOrigins']);
  const rawApprovals = record['approvals'];
  if (allowedOrigins === null || deniedOrigins === null || !Array.isArray(rawApprovals)) {
    return null;
  }
  const approvals: BrowserPolicyApproval[] = [];
  for (const entry of rawApprovals) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const approval = entry as Record<string, unknown>;
    const origin = approval['origin'];
    const expiresAt = approval['expiresAt'];
    if (typeof origin !== 'string' || !BROWSER_ORIGIN.test(origin)) return null;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) return null;
    approvals.push({ origin: origin.toLowerCase(), expiresAt });
  }
  return { allowedOrigins, deniedOrigins, approvals };
}

/** Validates one approval-card answer from the pane. */
export function parseBrowserDecision(value: unknown): {
  origin: string;
  decision: BrowserApprovalDecision;
  remember: boolean;
} | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const origin = record['origin'];
  const decision = record['decision'];
  if (typeof origin !== 'string' || !BROWSER_ORIGIN.test(origin)) return null;
  if (decision !== 'allow' && decision !== 'deny') return null;
  return { origin: origin.toLowerCase(), decision, remember: record['remember'] === true };
}

/** Validates the main-to-renderer approval event before the preload hands it to the pane. */
export function parseBrowserApprovalRequest(value: unknown): BrowserApprovalRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const origin = record['origin'];
  const url = record['url'];
  if (typeof origin !== 'string' || !BROWSER_ORIGIN.test(origin)) return null;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  return { origin: origin.toLowerCase(), url };
}

/**
 * A bounded outline of the page, run inside the renderer. It returns roles and short
 * accessible names only: no HTML, no attributes, no page text beyond the label. The
 * server assigns element refs and adds the untrusted label.
 */
const SNAPSHOT_SCRIPT = `(() => {
  const MAX_NODES = 120;
  const MAX_NAME = 120;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS']);
  const roles = {
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    A: 'link', BUTTON: 'button', INPUT: 'input', TEXTAREA: 'textbox', SELECT: 'combobox',
    IMG: 'image', P: 'text', LI: 'listitem', TABLE: 'table', FORM: 'form', NAV: 'navigation',
    MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', LABEL: 'label'
  };
  const nodes = [];
  let truncated = false;
  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, MAX_NAME);
  const nameOf = (el) => clean(
    el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.innerText || el.textContent
  );
  const walk = (el, depth) => {
    if (nodes.length >= MAX_NODES) { truncated = true; return; }
    if (depth > 12) return;
    if (SKIP.has(el.tagName)) return;
    const role = roles[el.tagName];
    if (role !== undefined) {
      const name = nameOf(el);
      if (name.length > 0) {
        nodes.push({
          role,
          name,
          submit:
            (el.tagName === 'BUTTON' && el.type === 'submit') ||
            (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'image')),
          password: el.tagName === 'INPUT' && el.type === 'password',
          form: el.form !== null && el.form !== undefined,
        });
      }
    }
    for (const child of el.children) walk(child, depth + 1);
  };
  if (document.body) walk(document.body, 0);
  return { url: location.href, title: document.title, nodes, truncated };
})()`;

/**
 * Resolves a `@eN` ref against the same ordered node list the snapshot produced, then
 * acts. A ref whose role or name changed since the snapshot fails instead of clicking
 * whatever now sits at that index.
 */
function actScript(params: Record<string, unknown>): string {
  return `(() => {
  const p = ${JSON.stringify(params)};
  const MAX_NODES = 120;
  const MAX_NAME = 120;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS']);
  const roles = {
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    A: 'link', BUTTON: 'button', INPUT: 'input', TEXTAREA: 'textbox', SELECT: 'combobox',
    IMG: 'image', P: 'text', LI: 'listitem', TABLE: 'table', FORM: 'form', NAV: 'navigation',
    MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', LABEL: 'label'
  };
  const nodes = [];
  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, MAX_NAME);
  const nameOf = (el) => clean(
    el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.innerText || el.textContent
  );
  const walk = (el, depth) => {
    if (nodes.length >= MAX_NODES || depth > 12) return;
    if (SKIP.has(el.tagName)) return;
    const role = roles[el.tagName];
    if (role !== undefined) {
      const name = nameOf(el);
      if (name.length > 0) nodes.push({ role, name, el });
    }
    for (const child of el.children) walk(child, depth + 1);
  };
  if (document.body) walk(document.body, 0);
  const node = nodes[p.ref - 1];
  if (!node) return { ok: false, reason: 'ref @e' + p.ref + ' is not on the page; take a new snapshot' };
  if (node.role !== p.role || node.name !== p.name) {
    return { ok: false, reason: 'ref @e' + p.ref + ' is stale; take a new snapshot' };
  }
  const el = node.el;
  try {
    if (p.action === 'click') {
      el.click();
    } else if (p.action === 'scroll') {
      el.scrollIntoView({ block: 'center' });
    } else if (p.action === 'press') {
      const key = p.key || 'Enter';
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
    } else if (p.action === 'type') {
      if (typeof el.focus === 'function') el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter === undefined) return { ok: false, reason: 'this element cannot be typed into' };
      setter.call(el, p.text || '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
  return { ok: true, role: node.role, name: node.name };
})()`;
}

/**
 * Only an absolute http(s) URL may be loaded from the bridge. A file, javascript or
 * data URL would let a caller reach beyond a page.
 */
export function parseBrowserCall(value: unknown): BrowserCall | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record['method'] === 'state') return { method: 'state' };
  if (record['method'] === 'read') {
    const action = record['action'];
    if (action === 'snapshot' || action === 'console' || action === 'requests' || action === 'url') {
      return { method: 'read', action };
    }
    return null;
  }
  if (record['method'] === 'act') {
    const action = record['action'];
    const ref = record['ref'];
    const role = record['role'];
    const name = record['name'];
    if (action !== 'click' && action !== 'type' && action !== 'scroll' && action !== 'press') {
      return null;
    }
    if (typeof ref !== 'number' || !Number.isInteger(ref) || ref < 1 || ref > 120) return null;
    if (typeof role !== 'string' || typeof name !== 'string') return null;
    const text = record['text'];
    const key = record['key'];
    return {
      method: 'act',
      action,
      ref,
      role: role.slice(0, 120),
      name: name.slice(0, 120),
      ...(typeof text === 'string' ? { text: text.slice(0, 4_000) } : {}),
      ...(typeof key === 'string' ? { key: key.slice(0, 32) } : {}),
    };
  }
  if (record['method'] !== 'navigate') return null;
  const url = record['url'];
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  const mode = record['mode'];
  const parsedMode =
    mode === 'read-only' || mode === 'ask' || mode === 'accept-edits' || mode === 'full-auto'
      ? mode
      : undefined;
  return { method: 'navigate', url: url.slice(0, 2_048), ...(parsedMode === undefined ? {} : { mode: parsedMode }) };
}

function browserState(page: BrowserPage): BrowserState {
  return {
    url: page.getURL(),
    title: page.getTitle(),
    loading: page.isLoading(),
    canGoBack: page.canGoBack(),
    canGoForward: page.canGoForward(),
  };
}

/**
 * The Electron-main side of the browser bridge. It answers `browser.call` requests with
 * a typed reply, and pushes `browser.state` on every page transition plus
 * `browser.takeover` when the view says the user took over. Page content and cookies
 * stay in the page; the messages carry only URL, title and navigation flags.
 */
export function attachBrowserBridge(
  host: SecretBridgeHost,
  options: BrowserHostOptions,
): BrowserHost {
  let page: BrowserPage | null = null;

  function notifyState(): void {
    if (page === null) return;
    options.notify({ type: 'browser.state', state: browserState(page) });
  }

  function ensurePage(): BrowserPage {
    if (page !== null) return page;
    const created = options.createPage();
    for (const event of [
      'did-start-loading',
      'did-stop-loading',
      'did-navigate',
      'did-navigate-in-page',
      'page-title-updated',
    ] satisfies BrowserPageEvent[]) {
      created.on(event, notifyState);
    }
    page = created;
    return created;
  }

  function reply(message: BrowserReply): void {
    try {
      // Electron's utilityProcess message port has no targetOrigin; the rule targets window.postMessage.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      host.postMessage(message);
    } catch (error) {
      options.logger?.warn('could not reply to the server browser request', {
        id: message.id,
        error: errorName(error),
      });
    }
  }

  async function runCall(call: BrowserCall): Promise<BrowserCallResult> {
    const current = ensurePage();
    if (call.method === 'state') return { method: 'state', state: browserState(current) };
    if (call.method === 'read') {
      if (call.action === 'url') {
        return {
          method: 'read',
          action: 'url',
          data: { action: 'url', url: current.getURL(), title: current.getTitle() },
        };
      }
      if (call.action === 'console') {
        return {
          method: 'read',
          action: 'console',
          data: { action: 'console', entries: current.consoleEntries(), truncated: false },
        };
      }
      if (call.action === 'requests') {
        return {
          method: 'read',
          action: 'requests',
          data: { action: 'requests', entries: current.requestEntries(), truncated: false },
        };
      }
      const raw = await current.evaluate(SNAPSHOT_SCRIPT);
      const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const nodes = Array.isArray(record['nodes'])
        ? record['nodes'].flatMap((node) => {
            if (typeof node !== 'object' || node === null) return [];
            const entry = node as Record<string, unknown>;
            if (typeof entry['role'] !== 'string' || typeof entry['name'] !== 'string') return [];
            return [
              {
                role: entry['role'],
                name: entry['name'],
                ...(entry['submit'] === true ? { submit: true } : {}),
                ...(entry['password'] === true ? { password: true } : {}),
                ...(entry['form'] === true ? { form: true } : {}),
              },
            ];
          })
        : [];
      return {
        method: 'read',
        action: 'snapshot',
        data: {
          action: 'snapshot',
          url: typeof record['url'] === 'string' ? record['url'] : current.getURL(),
          title: typeof record['title'] === 'string' ? record['title'] : current.getTitle(),
          nodes: nodes.slice(0, 120),
          truncated: record['truncated'] === true || nodes.length > 120,
        },
      };
    }
    if (call.method === 'act') {
      const raw = await current.evaluate(
        actScript({
          action: call.action,
          ref: call.ref,
          role: call.role,
          name: call.name,
          ...(call.text === undefined ? {} : { text: call.text }),
          ...(call.key === undefined ? {} : { key: call.key }),
        }),
      );
      const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      if (record['ok'] !== true) {
        throw new Error(
          typeof record['reason'] === 'string' ? record['reason'] : 'the browser action failed',
        );
      }
      return { method: 'act', action: call.action, ref: call.ref, role: call.role, name: call.name };
    }
    await current.loadURL(call.url, call.mode);
    return { method: 'navigate', url: current.getURL() || call.url, title: current.getTitle() };
  }

  host.on('message', (message) => {
    if (typeof message !== 'object' || message === null) return;
    const record = message as Record<string, unknown>;
    if (record['type'] !== 'browser.call') return;
    const id = readId(message);
    if (id === null) {
      options.logger?.warn('ignored a browser call without a usable id');
      return;
    }
    const call = parseBrowserCall(record['call']);
    if (call === null) {
      reply({ id, type: 'browser.reply', ok: false, error: UNSUPPORTED_CALL_ERROR });
      return;
    }
    void runCall(call).then(
      (value) => reply({ id, type: 'browser.reply', ok: true, value }),
      (error: unknown) => {
        options.logger?.warn('browser call failed', { id, error: errorName(error) });
        reply({ id, type: 'browser.reply', ok: false, error: BROWSER_CALL_FAILED_ERROR });
      },
    );
  });

  return {
    takeover: (active) => options.notify({ type: 'browser.takeover', active }),
    dispose: () => {
      page?.destroy();
      page = null;
    },
  };
}
