import { Button, EmptyState, IconButton, Input, buttonVariants } from '@tuffcode/ui';
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Hand, RotateCw, Wrench } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRpc } from '../../rpc/rpc-context';
import { useAppStore } from '../../store/app-store';
import type { BrowserApprovalRequest } from '../../types';
import { browserPaneMode } from './browser-mode';

/** Mirrors BROWSER_APPROVAL_TTL_MS in @tuffcode/shared; the renderer only patches settings. */
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The Browser dock. On the desktop the page is a native `WebContentsView` owned by the
 * main process, so a site that refuses framing (`X-Frame-Options: DENY`) still loads;
 * the pane only reports its bounds and whether an overlay covers it. In a browser tab
 * and on a paired phone there is no `browserView` surface, so the same component keeps
 * the sandboxed iframe fallback.
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // `localhost:5173` would parse as a scheme, so local hosts are recognized first.
  const candidate = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)
    ? `http://${trimmed}`
    : /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Anything that paints over the dock. A native view floats above renderer content, so
 * it must hide while a dialog, menu or the command palette is open.
 */
const OVERLAY_SELECTOR =
  '[role="dialog"], [role="menu"], [data-testid="command-palette"], [data-radix-popper-content-wrapper]';

export interface BrowserPaneProps {
  initialUrl?: string;
}

export function BrowserPane({ initialUrl }: BrowserPaneProps) {
  // The native view needs the desktop bridge surface; a browser tab and a paired phone
  // have none, so they keep the iframe (see browser-mode.ts).
  const view =
    browserPaneMode(window.tuffcode) === 'view' ? window.tuffcode?.browserView : undefined;
  const rpc = useRpc();
  const takeover = useAppStore((state) => state.browserTakeover);
  const threadId = useAppStore((state) => state.activeThreadId);
  const connected = useAppStore((state) => state.connection === 'open');
  const [leaseBusy, setLeaseBusy] = useState(false);
  const [leaseKnown, setLeaseKnown] = useState(false);
  const [history, setHistory] = useState<string[]>(() =>
    initialUrl === undefined ? [] : [initialUrl],
  );
  const [index, setIndex] = useState(initialUrl === undefined ? -1 : 0);
  const [draft, setDraft] = useState(initialUrl ?? '');
  const [error, setError] = useState<string | null>(null);
  const [denial, setDenial] = useState<string | null>(null);
  /** The URL the native view is actually showing, reported by main. */
  const [viewUrl, setViewUrl] = useState<string | null>(null);
  const [approval, setApproval] = useState<BrowserApprovalRequest | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const leaseRef = useRef(false);
  leaseRef.current = takeover;

  const setLease = useCallback(
    async (active: boolean) => {
      if (threadId === null) return;
      setLeaseBusy(true);
      try {
        await rpc.request('browser.takeover', { threadId, active });
      } finally {
        setLeaseBusy(false);
      }
    },
    [rpc, threadId],
  );

  // The lease is server state: after a renderer reload the event is gone, so read it.
  // Re-read when the socket reconnects; a failed read keeps the buttons pending.
  useEffect(() => {
    if (threadId === null || !connected) return;
    let disposed = false;
    void rpc.request('browser.get', { threadId }).then(
      (state) => {
        if (disposed) return;
        useAppStore.getState().setBrowserTakeover(state.takeover);
        setLeaseKnown(true);
      },
      () => {
        if (!disposed) setLeaseKnown(false);
      },
    );
    return () => {
      disposed = true;
    };
  }, [rpc, threadId, connected]);

  // Closing the pane gives the page back, so a later agent call is not refused forever.
  useEffect(
    () => () => {
      if (!leaseRef.current || threadId === null) return;
      void rpc.request('browser.takeover', { threadId, active: false }).catch(() => undefined);
    },
    [rpc, threadId],
  );
  const current = index >= 0 ? (history[index] ?? null) : null;
  /** The native surface (or iframe) is on screen once the pane or the view has a page. */
  const surfaceShown = current !== null || viewUrl !== null;
  const settings = useAppStore((state) => state.settings);

  /**
   * The native view's own page. The agent can navigate without the pane's URL bar, so the
   * pane mirrors the view state instead of treating its own history as the page. Without
   * this the surface stays unmounted on an agent-only navigation, its bounds are never
   * reported, and the native view is 0x0: real input then lands outside the page.
   */
  useEffect(() => {
    if (view === undefined) return;
    let disposed = false;
    let lastUrl = '';
    const sync = (): void => {
      void view.getState().then(
        (state) => {
          if (disposed || state === null) return;
          const url = state.pageUrl;
          if (typeof url !== 'string' || url.length === 0 || url === lastUrl) return;
          lastUrl = url;
          setViewUrl(url);
          // Mirror an agent-only navigation into the address bar when the user has
          // not typed anything there, so the pane reads as the page it is showing.
          setDraft((existing) => (existing.length === 0 ? url : existing));
        },
        () => undefined,
      );
    };
    sync();
    const timer = setInterval(sync, 700);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [view]);

  const navigate = useCallback(
    (raw: string) => {
      const url = normalizeBrowserUrl(raw);
      if (url === null) {
        setError('Enter an http or https address.');
        return;
      }
      setError(null);
      setDenial(null);
      setDraft(url);
      setHistory((entries) => [...entries.slice(0, index + 1), url]);
      setIndex((value) => value + 1);
      view?.navigate(url);
    },
    [index, view],
  );

  function submit(event: FormEvent): void {
    event.preventDefault();
    navigate(draft);
  }

  function step(delta: number): void {
    const next = index + delta;
    const url = history[next];
    if (url === undefined) return;
    setIndex(next);
    setDraft(url);
    view?.navigate(url);
  }

  function reload(): void {
    if (view !== undefined) {
      const target = current ?? viewUrl;
      if (target !== null) view.navigate(target);
      return;
    }
    setReloadKey((value) => value + 1);
  }

  // The renderer reports CSS pixels, which are DIPs; main converts once before
  // applying them. Resize, dock drag and zoom all surface as a new rect. The effect
  // keys on the surface appearing, not on each URL, so a navigation does not zero
  // the bounds that were just reported for the same surface.
  useEffect(() => {
    if (view === undefined || !surfaceShown) return;
    const surface = surfaceRef.current;
    if (surface === null) return;
    const report = (): void => {
      const rect = surface.getBoundingClientRect();
      view.setBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(surface);
    window.addEventListener('resize', report);
    window.addEventListener('scroll', report, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
      window.removeEventListener('scroll', report, true);
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    };
  }, [view, surfaceShown]);

  useEffect(() => {
    if (view === undefined) return;
    const update = (): void => {
      view.setObscured(document.querySelector(OVERLAY_SELECTOR) !== null);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'data-testid', 'data-state'],
    });
    return () => {
      observer.disconnect();
      view.setObscured(false);
    };
  }, [view]);

  useEffect(() => {
    if (view === undefined) return;
    return view.onDenied((reason) => setDenial(reason));
  }, [view]);

  // Main reads the policy from the settings store itself, so closing this pane cannot
  // leave a stale policy behind; the pane only reports approvals and asks for cookies.
  // A pending approval can arrive before this pane mounts, so read the view state too.
  useEffect(() => {
    if (view === undefined) return;
    const unsubscribe = view.onApproval?.((request) => setApproval(request));
    void view
      .getState()
      .then((state) => {
        if (state?.approval !== null && state?.approval !== undefined) setApproval(state.approval);
      })
      .catch(() => undefined);
    return () => unsubscribe?.();
  }, [view]);

  async function answerApproval(decision: 'allow' | 'deny', remember: boolean): Promise<void> {
    const request = approval;
    if (request === null) return;
    setApproval(null);
    setDenial(null);
    view?.decideApproval?.(request.origin, decision, remember);
    if (settings === null) return;
    const browser = settings.browser;
    if (decision === 'deny') {
      if (!browser.deniedOrigins.includes(request.origin)) {
        await rpc
          .request('settings.set', {
            patch: {
              browser: { ...browser, deniedOrigins: [...browser.deniedOrigins, request.origin] },
            },
          })
          .catch(() => undefined);
      }
      return;
    }
    if (!remember) return;
    const now = new Date();
    await rpc
      .request('settings.set', {
        patch: {
          browser: {
            ...browser,
            approvals: [
              ...browser.approvals.filter((entry) => entry.origin !== request.origin),
              {
                origin: request.origin,
                approvedAt: now.toISOString(),
                expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
              },
            ],
          },
        },
      })
      .catch(() => undefined);
  }

  return (
    <div data-testid="browser-pane" className="flex h-full min-h-0 flex-col">
      <form
        onSubmit={submit}
        className="flex shrink-0 items-center gap-1 border-b border-border p-2"
      >
        <IconButton
          icon={ArrowLeft}
          label="Back"
          size="sm"
          disabled={index <= 0}
          onClick={() => step(-1)}
        />
        <IconButton
          icon={ArrowRight}
          label="Forward"
          size="sm"
          disabled={index >= history.length - 1}
          onClick={() => step(1)}
        />
        <IconButton
          icon={RotateCw}
          label="Reload"
          size="sm"
          disabled={current === null && viewUrl === null}
          onClick={reload}
        />
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Type a URL"
          aria-label="Address"
          spellCheck={false}
          className="h-7 flex-1 text-xs"
          data-testid="browser-address"
        />
        {view === undefined ? null : (
          <IconButton
            icon={Wrench}
            label="Browser DevTools"
            size="sm"
            data-testid="browser-devtools"
            onClick={() => view.openDevTools()}
          />
        )}
        <Button
          variant="ghost"
          size="sm"
          data-testid="browser-takeover"
          disabled={leaseBusy || threadId === null || !leaseKnown}
          onClick={() => void setLease(!takeover)}
        >
          <Hand className="mr-1 size-3" />
          {!leaseKnown ? 'Checking…' : takeover ? 'Release' : 'Take over'}
        </Button>
        <IconButton
          icon={ExternalLink}
          label="Open in your browser"
          size="sm"
          disabled={
            (current === null && viewUrl === null) || window.tuffcode?.openExternal === undefined
          }
          onClick={() => {
            const target = current ?? viewUrl;
            if (target !== null) window.tuffcode?.openExternal?.(target);
          }}
        />
      </form>
      {takeover ? (
        <p data-testid="browser-taken-over" className="px-3 py-1 text-2xs text-warning-foreground">
          You own the page. The agent cannot act until you release it.
        </p>
      ) : null}
      {error !== null ? <p className="px-3 py-1 text-2xs text-error-foreground">{error}</p> : null}
      {denial !== null ? (
        <p data-testid="browser-denied" className="px-3 py-1 text-2xs text-warning-foreground">
          {denial}
        </p>
      ) : null}
      {approval !== null ? (
        <div
          data-testid="browser-approval"
          className="shrink-0 border-b border-border bg-muted/40 px-3 py-2 text-xs"
        >
          <p className="text-foreground">
            Private address <span className="font-mono">{approval.origin}</span>. Allow the browser
            to open it?
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="browser-approval-allow"
              className={buttonVariants({ variant: 'secondary', size: 'sm' })}
              onClick={() => void answerApproval('allow', false)}
            >
              Allow once
            </button>
            <button
              type="button"
              data-testid="browser-approval-remember"
              className={buttonVariants({ variant: 'primary', size: 'sm' })}
              onClick={() => void answerApproval('allow', true)}
            >
              Allow and remember
            </button>
            <button
              type="button"
              data-testid="browser-approval-deny"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              onClick={() => void answerApproval('deny', false)}
            >
              Deny
            </button>
          </div>
        </div>
      ) : null}
      {current === null && viewUrl === null ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            icon={Globe}
            title="Browse the web"
            description="Type a URL to open a site. Local dev servers work too."
          />
        </div>
      ) : view === undefined ? (
        <>
          <iframe
            key={`${current ?? viewUrl}#${reloadKey}`}
            src={current ?? viewUrl ?? ''}
            title="Browser"
            data-testid="browser-frame"
            sandbox="allow-scripts allow-forms allow-same-origin"
            referrerPolicy="no-referrer"
            className="min-h-0 w-full flex-1 border-0 bg-white"
          />
          <p className="shrink-0 border-t border-border px-3 py-1 text-2xs text-muted-foreground">
            A blank page usually means the site does not allow embedding. Open it in your browser
            instead.
          </p>
        </>
      ) : (
        <>
          {/* The native view paints over this placeholder; it is only the bounds source. */}
          <div ref={surfaceRef} data-testid="browser-view-surface" className="min-h-0 flex-1" />
          <p className="shrink-0 border-t border-border px-3 py-1 text-2xs text-muted-foreground">
            Rendered by the native browser view. The agent can read this page; downloads, pop-ups
            and permission prompts are blocked.
          </p>
        </>
      )}
    </div>
  );
}
