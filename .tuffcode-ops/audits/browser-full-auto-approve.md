# browser-full-auto + auto-open dock audit

Branch: fix/browser-full-auto-approve
Worktree: D:\tuffcode
Commit: (see git log)
PR: https://github.com/tuffcode-net/tuffcode/pull/556

## Problem

1. In full auto the agent kept getting an approval card when driving the built-in
   browser to a PRIVATE address (localhost, LAN, .local). The user wants full auto to
   mean "let the browser do anything, no approval cards".
2. When the agent starts using the browser, the user had to click a link to open the
   dock. The dock should open automatically on the right.

## Root cause (browser)

The approval card is NOT raised by `packages/server/src/browser/policy.ts`
(`decideBrowserOrigin`), which is exported but has no production caller (only its own
test). The real gate is the desktop main process:

- agent tool: `case 'browser'`/`navigate` in packages/server/src/tools/extra.ts ->
  `deps.browserNavigate(url)`.
- wiring: packages/server/src/server.ts `browserNavigate` -> `browser.call({method:'navigate', url})`.
- bridge: packages/server/src/browser/bridge.ts posts the call over the utility port.
- desktop: apps/desktop/src/bridge.ts `runCall` -> `current.loadURL(call.url)` where
  `current = ensurePage()` -> `browserView().page()`.
- the decision: apps/desktop/src/browser-view.ts `navigate()` -> `decide()` ->
  `browserNavigationDecision(...)`, which has no permission-mode awareness and always
  returns `approve` for a private origin. `navigate()` then throws and calls
  `options.onApproval`, which main.ts sends to the renderer as the card. Redirects
  follow the same path via `onBeforeRequest`.

So the fix must thread the thread's permission mode from the server, through the bridge,
into the desktop decision.

## Change

### Browser full auto

- packages/server/src/browser/policy.ts: `decideBrowserOrigin` now returns `allow` for a
  private origin in full auto. (This function is currently unused in production, but it
  is the documented server-side origin policy and now matches the desktop behavior, so
  the two cannot drift.)
- packages/server/src/browser/bridge.ts: `BrowserCall['navigate']` carries an optional
  `mode?: PermissionMode`.
- packages/server/src/tools/extra.ts: the `browser` case resolves the thread's mode
  (via `resolveScope` from cwd/threadId) and passes it to `browserNavigate`. It also
  emits a new `browser.activity` server event after every browser action so the dock can
  auto-open.
- packages/server/src/server.ts: `browserNavigate` forwards `mode` into the bridge call.
- apps/desktop/src/bridge.ts: `BrowserCall['navigate']` carries `mode?`; `parseBrowserCall`
  validates it (drops an invalid mode); `runCall` passes it to `page.loadURL`;
  `BrowserPage.loadURL` takes an optional `mode`. A local `PermissionMode` type is
  declared because the preload bundle must not import a workspace package at runtime.
- apps/desktop/src/browser-view.ts: `browserNavigationDecision` takes a `mode` and
  returns `allow` for a private origin in full auto (deny list still wins). `navigate()`
  and `decide()` thread the mode; a `lastAgentMode` is remembered so a redirect that
  follows an agent navigation is graded the same way (a user-typed URL resets it to
  `ask`).

The tool classifier (packages/adapters/src/openai/tools.ts) is unchanged for browser:
navigate and safe interactions already auto-allow in full auto, and the
submit/password/form exception is KEPT on purpose. That is the "ask me a question" for
credentials and important actions: when the agent is about to submit a form or type into
a password/credential field, it still raises an approval (which surfaces as a question
the user answers), rather than doing it silently. Read-only still denies browser
navigation; ask and accept-edits still ask for private origins.

### Auto-open the dock

- packages/contracts/src/events.ts: new `browser.activity` server event
  `{ threadId, action }`.
- packages/server/src/tools/extra.ts: emits `browser.activity` after each browser action.
- apps/web/src/rpc/client.ts: on `browser.activity`, calls `requestInspectorTab('browser')`,
  which opens the Browser tab in the right dock (the same path the user's click uses).
  If the dock is already open it just brings the tab to front; no duplicate open.

## Files touched

- packages/server/src/browser/policy.ts
- packages/server/src/browser/policy.test.ts
- packages/server/src/browser/bridge.ts
- packages/server/src/server.ts
- packages/server/src/tools/extra.ts
- packages/server/src/tools/extra.test.ts
- packages/contracts/src/events.ts
- apps/desktop/src/bridge.ts
- apps/desktop/src/bridge.test.ts
- apps/desktop/src/browser-view.ts
- apps/desktop/src/browser-view.test.ts
- apps/web/src/rpc/client.ts

No dependency or lockfile edit.

## Commands run and tails

```
$ pnpm check
Found 104 warnings and 0 errors.
check-emdash: clean (894 files scanned)
```

The 104 lint warnings are pre-existing (e2e console statements, preserve-caught-error in
e2e/mobile.spec.ts); none are introduced by this change.

```
$ npx vitest run packages/server/src/browser packages/server/src/tools/extra.test.ts \
    packages/adapters/src/openai/tools.test.ts packages/adapters/src/permission-parity.test.ts \
    packages/adapters/src/claude/tuffcode-tools.test.ts apps/desktop/src/bridge.test.ts \
    apps/desktop/src/browser-view.test.ts
 Test Files  8 passed (8)
      Tests  219 passed | 3 skipped (222)
```

```
$ npx vitest run apps/web/src/rpc/client.test.ts packages/contracts
 Test Files  6 passed (6)
      Tests  91 passed (91)
```

New tests:
- packages/server/src/browser/policy.test.ts: full auto allows a private origin; the
  other modes still ask; read-only still denies.
- apps/desktop/src/browser-view.test.ts: full auto allows loopback/RFC1918/link-local and
  a public name that resolves into the LAN; the deny list still wins over full auto.
- apps/desktop/src/bridge.test.ts: `parseBrowserCall` carries a valid mode and drops an
  invalid one.
- packages/server/src/tools/extra.test.ts: a navigate carries the thread's mode
  (resolved from cwd) and emits `browser.activity`.

## Verification class

local-host for the unit half (the policy function, the desktop decision, the bridge
parser, and the tool executor are all pure and tested with injected resolvers/fakes).
The full E2E browser interaction spec (e2e/browser-interaction.spec.ts) was NOT run here;
it needs the Electron build. It asserts the submit-click asks even in full auto, which
this change preserves.

## Deviations

- The classifier's submit/password/form full-auto exception is intentionally kept, not
  removed. The user asked for "everything full auto in the browser", but for credentials
  and form submits the requested behavior is "ask me a question", so the agent still
  raises an approval (surfaces as a question) for those rather than acting silently.
- `decideBrowserOrigin` in the server policy is updated for consistency but remains
  without a production caller; the production path is the desktop view, which is what
  actually changed behavior.
