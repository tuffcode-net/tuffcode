import { z } from 'zod';
import { browserRefRegistry, type PermissionMode } from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import { unwrapPortMessage } from '../ipc.js';

/**
 * The server's side of the desktop browser bridge. The server runs as an Electron
 * `utilityProcess`, so the channel is the same `parentPort` the secret bridge uses;
 * the interface keeps it testable without Electron.
 */
export interface BrowserPort {
  postMessage(message: unknown): void;
  on(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  off?(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  start?(): void;
}

/** The page state main reports; no page content ever travels in it. */
export const BrowserStateSchema = z.object({
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
});
export type BrowserState = z.infer<typeof BrowserStateSchema>;

/** The page read actions the browser tool uses. */
export const BrowserReadActionSchema = z.enum([
  'snapshot',
  'console',
  'requests',
  'url',
  'screenshot',
]);
export type BrowserReadAction = z.infer<typeof BrowserReadActionSchema>;

/** The accessibility states the model needs to decide what to do next. */
export interface BrowserNodeState {
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly pressed?: boolean;
  readonly required?: boolean;
  readonly readonly?: boolean;
  readonly invalid?: boolean;
  readonly focused?: boolean;
  readonly busy?: boolean;
  readonly modal?: boolean;
}

/** One element in the bounded outline; the ref is assigned by the server formatter. */
export interface BrowserSnapshotNode {
  readonly role: string;
  readonly name: string;
  /** Backend node id, kept for the registry so an action resolves this exact node. */
  readonly backendId?: number;
  /** The frame owning the node, when the protocol reported one. */
  readonly frameId?: string;
  /** The accessibility state, when any state property was present. */
  readonly state?: BrowserNodeState;
  /** The live field content, never present for a password field. */
  readonly value?: string;
  /** A submit control, a credential field or anything inside a form. */
  readonly submit?: boolean;
  readonly password?: boolean;
  readonly form?: boolean;
}

export interface BrowserConsoleEntry {
  readonly level: string;
  readonly text: string;
}

export interface BrowserRequestEntry {
  readonly method: string;
  readonly url: string;
  readonly status: number;
}

export type BrowserReadData =
  | {
      readonly action: 'snapshot';
      readonly url: string;
      readonly title: string;
      readonly nodes: readonly BrowserSnapshotNode[];
      readonly truncated: boolean;
      /** True when the DOM flags could not be read, so every ref must grade risky. */
      readonly unclassified?: boolean;
    }
  | {
      readonly action: 'console';
      readonly entries: readonly BrowserConsoleEntry[];
      readonly truncated: boolean;
    }
  | {
      readonly action: 'requests';
      readonly entries: readonly BrowserRequestEntry[];
      readonly truncated: boolean;
    }
  | { readonly action: 'url'; readonly url: string; readonly title: string }
  | {
      readonly action: 'screenshot';
      readonly data: string;
      readonly mediaType: string;
      readonly width: number;
      readonly height: number;
      readonly truncated: boolean;
    };

/** Every interaction action, executed as real browser input over the DevTools protocol. */
export type BrowserActAction =
  | 'click'
  | 'doubleClick'
  | 'rightClick'
  | 'hover'
  | 'type'
  | 'select'
  | 'scroll'
  | 'press';

export const BROWSER_ACT_ACTIONS = [
  'click',
  'doubleClick',
  'rightClick',
  'hover',
  'type',
  'select',
  'scroll',
  'press',
] as const;

export type BrowserWaitFor = 'load' | 'idle' | 'url' | 'title' | 'text';

export type BrowserCall =
  | {
      readonly method: 'navigate';
      readonly url: string;
      /**
       * The server's origin policy already allowed this exact navigation, so the
       * desktop must not ask the pane a second time for it.
       */
      readonly approved?: boolean;
      /**
       * The thread's permission mode, carried only so redirects during this load
       * are graded the same way on the desktop, where they are observed. The
       * initial decision above is made by the server, never recomputed from it.
       */
      readonly mode?: PermissionMode;
    }
  | { readonly method: 'state' }
  | { readonly method: 'read'; readonly action: BrowserReadAction }
  | {
      readonly method: 'act';
      readonly action: BrowserActAction;
      readonly ref: number;
      readonly role: string;
      readonly name: string;
      readonly text?: string;
      readonly key?: string;
      readonly replace?: boolean;
      readonly frameId?: string;
      /** Registry identity and snapshot-time risk flags, injected by the server. */
      readonly backendId?: number;
      readonly expectedSubmit?: boolean;
      readonly expectedPassword?: boolean;
      readonly expectedForm?: boolean;
      readonly expectedUnclassified?: boolean;
    }
  | {
      readonly method: 'wait';
      readonly for: BrowserWaitFor;
      readonly value?: string;
      readonly timeoutMs?: number;
    };

/** What one action observed: a stale ref and a refused control fail here, not silently. */
export interface BrowserActOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly role?: string;
  readonly name?: string;
  readonly frameId?: string;
}

export interface BrowserWaitOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly state: BrowserState;
}

export type BrowserCallResult =
  | { readonly method: 'navigate'; readonly url: string; readonly title: string }
  | { readonly method: 'state'; readonly state: BrowserState }
  | {
      readonly method: 'read';
      readonly action: BrowserReadAction;
      readonly data: BrowserReadData;
    }
  | {
      readonly method: 'act';
      readonly action: BrowserActAction;
      readonly ref: number;
      readonly outcome: BrowserActOutcome;
    }
  | { readonly method: 'wait'; readonly outcome: BrowserWaitOutcome };

export interface BrowserBridgeOptions {
  /** Per-call timeout. Navigation is slower than a secret read, so the default is larger. */
  timeoutMs?: number;
}

/** What the rest of the server sees. `available` is false without a parent port. */
export interface Browser {
  readonly available: boolean;
  call(call: BrowserCall): Promise<BrowserCallResult>;
  onState(listener: (state: BrowserState) => void): () => void;
  onTakeover(listener: (active: boolean) => void): () => void;
  /** True while the user owns the page; every agent call refuses until released. */
  isTakenOver(): boolean;
  /** The server owns the lease so a phone and the desktop agree. */
  setTakeover(active: boolean): void;
  dispose(): void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const UNAVAILABLE = 'browser bridge unavailable';
const CLOSED = 'browser bridge closed';
export const TAKEOVER_MESSAGE =
  'the user has taken over the browser; wait for them to release it before acting';

const NavigateResultSchema = z.object({
  method: z.literal('navigate'),
  url: z.string(),
  title: z.string(),
});
const StateResultSchema = z.object({ method: z.literal('state'), state: BrowserStateSchema });

const SnapshotNodeSchema = z.object({
  role: z.string(),
  name: z.string(),
  backendId: z.number().optional(),
  frameId: z.string().optional(),
  state: z
    .object({
      disabled: z.boolean().optional(),
      checked: z.boolean().optional(),
      selected: z.boolean().optional(),
      expanded: z.boolean().optional(),
      pressed: z.boolean().optional(),
      required: z.boolean().optional(),
      readonly: z.boolean().optional(),
      invalid: z.boolean().optional(),
      focused: z.boolean().optional(),
      busy: z.boolean().optional(),
      modal: z.boolean().optional(),
    })
    .optional(),
  value: z.string().optional(),
  submit: z.boolean().optional(),
  password: z.boolean().optional(),
  form: z.boolean().optional(),
});
const ActResultSchema = z.object({
  method: z.literal('act'),
  action: z.enum(BROWSER_ACT_ACTIONS),
  ref: z.number(),
  outcome: z.object({
    ok: z.boolean(),
    reason: z.string().optional(),
    role: z.string().optional(),
    name: z.string().optional(),
    frameId: z.string().optional(),
  }),
});
const WaitResultSchema = z.object({
  method: z.literal('wait'),
  outcome: z.object({
    ok: z.boolean(),
    reason: z.string().optional(),
    state: BrowserStateSchema,
  }),
});
const ReadResultSchema = z.object({
  method: z.literal('read'),
  action: BrowserReadActionSchema,
  data: z.union([
    z.object({
      action: z.literal('snapshot'),
      url: z.string(),
      title: z.string(),
      nodes: SnapshotNodeSchema.array(),
      truncated: z.boolean(),
      unclassified: z.boolean().optional(),
    }),
    z.object({
      action: z.literal('console'),
      entries: z.object({ level: z.string(), text: z.string() }).array(),
      truncated: z.boolean(),
    }),
    z.object({
      action: z.literal('requests'),
      entries: z.object({ method: z.string(), url: z.string(), status: z.number() }).array(),
      truncated: z.boolean(),
    }),
    z.object({ action: z.literal('url'), url: z.string(), title: z.string() }),
    z.object({
      action: z.literal('screenshot'),
      data: z.string(),
      mediaType: z.string(),
      width: z.number(),
      height: z.number(),
      truncated: z.boolean(),
    }),
  ]),
});

const BrowserReplySchema = z.object({
  id: z.string(),
  type: z.literal('browser.reply').optional(),
  ok: z.boolean(),
  value: z.unknown().optional(),
  error: z.string().optional(),
});

const BrowserNotificationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('browser.state'), state: BrowserStateSchema }),
  z.object({ type: z.literal('browser.takeover'), active: z.boolean() }),
]);

interface PendingCall {
  readonly method: BrowserCall['method'];
  readonly resolve: (value: BrowserCallResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function parseResult(method: BrowserCall['method'], value: unknown): BrowserCallResult | null {
  const parsed =
    method === 'navigate'
      ? NavigateResultSchema.safeParse(value)
      : method === 'state'
        ? StateResultSchema.safeParse(value)
        : method === 'act'
          ? ActResultSchema.safeParse(value)
          : method === 'wait'
            ? WaitResultSchema.safeParse(value)
            : ReadResultSchema.safeParse(value);
  return parsed.success ? (parsed.data as BrowserCallResult) : null;
}

/**
 * Request/reply client for the desktop browser view. Requests are
 * `{id, type: 'browser.call', call}`; main answers `{id, type: 'browser.reply', ok,
 * value?, error?}` and pushes `browser.state` / `browser.takeover` notifications.
 * Payloads carry only the call the caller made and the page state main reports; no
 * page content, no secrets, and nothing is logged here.
 */
export function createBrowserBridge(
  port: BrowserPort | undefined,
  options: BrowserBridgeOptions = {},
): Browser {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, PendingCall>();
  const stateListeners = new Set<(state: BrowserState) => void>();
  const takeoverListeners = new Set<(active: boolean) => void>();
  let lastSnapshotUrl: string | null = null;
  let takeover = false;
  let disposed = false;
  let closed = false;

  function rejectAll(message: string): void {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  function onMessage(message: unknown): void {
    const payload = unwrapPortMessage(message);
    const notification = BrowserNotificationSchema.safeParse(payload);
    if (notification.success) {
      if (notification.data.type === 'browser.state') {
        // A link click or an SPA route change only emits state; the refs are stale.
        if (lastSnapshotUrl !== null && notification.data.state.url !== lastSnapshotUrl) {
          browserRefRegistry.reset();
          lastSnapshotUrl = null;
        }
        for (const listener of stateListeners) listener(notification.data.state);
      } else {
        // The view reports the user taking the page; the server keeps the lease.
        takeover = notification.data.active;
        for (const listener of takeoverListeners) listener(notification.data.active);
      }
      return;
    }
    const parsed = BrowserReplySchema.safeParse(payload);
    if (!parsed.success) return;
    const reply = parsed.data;
    const entry = pending.get(reply.id);
    if (entry === undefined) return;
    pending.delete(reply.id);
    clearTimeout(entry.timer);
    if (!reply.ok) {
      entry.reject(new Error(reply.error ?? 'browser call failed'));
      return;
    }
    const result = parseResult(entry.method, reply.value);
    if (result === null) {
      entry.reject(new Error('browser reply was malformed'));
      return;
    }
    if (result.method === 'navigate') {
      // The page changed: refs from the previous page must not grade the new one.
      browserRefRegistry.reset();
      lastSnapshotUrl = null;
    } else if (result.method === 'read' && result.data.action === 'snapshot') {
      // The classifier reads this synchronously, so the last snapshot is the page truth.
      lastSnapshotUrl = result.data.url;
      // An unreadable DOM means no node carries a risk flag, so every ref is marked
      // risky instead of grading a submit button safe by omission.
      const unclassified = result.data.unclassified === true;
      browserRefRegistry.remember(
        result.data.nodes.map((node, index) => ({
          ref: index + 1,
          role: node.role,
          name: node.name,
          submit: unclassified || node.submit === true,
          password: unclassified || node.password === true,
          form: unclassified || node.form === true,
          ...(node.backendId === undefined ? {} : { backendId: node.backendId }),
          ...(node.frameId === undefined ? {} : { frameId: node.frameId }),
          ...(unclassified ? { unclassified: true } : {}),
        })),
      );
    }
    entry.resolve(result);
  }

  function onClose(): void {
    closed = true;
    rejectAll(CLOSED);
  }

  if (port !== undefined) {
    port.on('message', onMessage);
    port.on('close', onClose);
    port.start?.();
  }

  function call(request: BrowserCall): Promise<BrowserCallResult> {
    if (port === undefined) return Promise.reject(new Error(UNAVAILABLE));
    if (disposed) return Promise.reject(new Error('browser bridge disposed'));
    if (closed) return Promise.reject(new Error(CLOSED));
    if (takeover) return Promise.reject(new Error(TAKEOVER_MESSAGE));
    const id = newId('brw');
    const { promise, resolve, reject } = Promise.withResolvers<BrowserCallResult>();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`browser ${request.method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    pending.set(id, { method: request.method, resolve, reject, timer });
    try {
      port.postMessage({ id, type: 'browser.call', call: request });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('browser call failed'));
    }
    return promise;
  }

  return {
    available: port !== undefined,
    call,
    onState: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onTakeover: (listener) => {
      takeoverListeners.add(listener);
      return () => takeoverListeners.delete(listener);
    },
    isTakenOver: () => takeover,
    setTakeover: (active) => {
      if (takeover === active) return;
      takeover = active;
      for (const listener of takeoverListeners) listener(active);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      takeover = false;
      browserRefRegistry.reset();
      rejectAll('browser bridge disposed');
      stateListeners.clear();
      takeoverListeners.clear();
      port?.off?.('message', onMessage);
      port?.off?.('close', onClose);
    },
  };
}
