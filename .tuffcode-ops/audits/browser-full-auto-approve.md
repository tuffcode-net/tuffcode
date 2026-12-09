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

All counts below are from the final commit; the file-scan count is 895 (one new test file
segment added the audit itself).

```
$ pnpm check
Found 104 warnings and 0 errors.
check-emdash: clean (895 files scanned)
```

The 104 lint warnings are pre-existing (e2e console statements, preserve-caught-error in
e2e/mobile.spec.ts); none are introduced by this change.

```
$ npx vitest run packages/server/src/browser packages/server/src/tools/extra.test.ts \
    packages/adapters/src/openai/tools.test.ts packages/adapters/src/permission-parity.test.ts \
    packages/adapters/src/claude/tuffcode-tools.test.ts apps/desktop/src/bridge.test.ts \
    apps/desktop/src/browser-view.test.ts
 Test Files  8 passed (8)
      Tests  221 passed | 3 skipped (224)
```

```
$ npx vitest run apps/web/src/rpc/client.test.ts packages/contracts
 Test Files  6 passed (6)
      Tests  91 passed (91)
```

New / updated tests:
- packages/server/src/browser/policy.test.ts: full auto allows a private origin; the
  other modes still ask; read-only still denies.
- apps/desktop/src/browser-view.test.ts: full auto allows loopback/RFC1918/link-local and
  a public name that resolves into the LAN; the deny list still wins over full auto.
- apps/desktop/src/bridge.test.ts: `parseBrowserCall` carries a valid mode and drops an
  invalid one.
- packages/server/src/tools/extra.test.ts: a navigate carries the thread's mode AND
  asserts the `browser.activity` event is emitted (the harness now threads a threadId
  into the tool context, since `signalActivity` no-ops without one). A second test covers
  a read action and the suppression case (no threadId, no resolvable worktree).

## Review response (round 1)

An independent review flagged four issues; all are addressed in the final commit:

- Test gap (VALID): the first draft's "emits browser.activity" test never inspected
  `h.events` and, because the harness passed no threadId, the event could not fire.
  Fixed: the harness now threads a threadId, and the test asserts the event payload.
- `lastAgentMode` leak (VALID): a previous full-auto navigation could leak into a later
  navigation when the server omitted the mode. Fixed: `navigate()` now uses
  `mode ?? 'ask'` (fail closed) and a `pendingAgentMode` is reset to 'ask' once the load
  settles; the redirect listener keeps using the in-flight mode.
- Dock open stole the dock from a background thread (VALID): `client.ts` now opens the
  dock only when `event.threadId` equals the active thread id.
- Duplicated `PermissionMode` union (suggestion): `apps/desktop/src/bridge.ts` now
  `import type { PermissionMode } from '@tuffcode/contracts'` (type-only, erased at build,
  no runtime preload import) and re-exports it.
- `decideBrowserOrigin` has no production caller (suggestion): a doc note now states it is
  the reference, kept in lockstep with the desktop's live `browserNavigationDecision`.

Not acted on (out of scope / reviewer error):
- The review's "18 files, +518/-43" header and the claim that the sidebar commit 80e77dc
  is bundled in are incorrect for this PR. The branch delta is 13 files (+403/-40) and
  contains only this change's commits; 80e77dc is the branch base, not part of the diff.
  The sidebar re-render point therefore does not apply to this PR.
- "Two audit files committed": only this PR's single audit is committed. Committing the
  audit follows AGENTS.md ("Every change ships with an audit ... No audit, no merge") and
  the established force-add convention; it is kept.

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

## Merge update (main #555 landed underneath this branch)

`main` gained CDP browser automation (#555) while this branch was open: the server
now decides the origin rule (`server.ts` calls `decideBrowserOrigin`) and sends
`approved` to the desktop, which still runs its own deny-list gate. Conflicts in
`apps/desktop/src/bridge.ts`, `browser-view.ts`, `packages/server/src/browser/bridge.ts`,
`packages/server/src/server.ts`, and `packages/server/src/tools/extra.ts` (plus their
tests) were resolved by keeping #555's architecture and layering this PR on it:

- The full-auto allow lives in the server policy (`decideBrowserOrigin` returns
  `allow` for a private origin in full auto), so the server sends `approved: true`
  and no card is raised; the desktop deny list still wins over an approved call.
- `mode` still travels on the navigate call, only so the desktop grades redirects
  during that load the same way (the server cannot observe redirects); it is reset
  to `ask` once the load settles (fail closed when the server omits it).
- The `browser.activity` event fires after navigate, act (only when the CDP outcome
  is ok), wait, and read actions; the renderer opens the Browser dock tab only for
  the active thread.
- The old DOM-`evaluate` act path from this branch was dropped in favour of the
  CDP dispatch from #555; the duplicate `PermissionMode` import the auto-merge left
  in `extra.ts` was removed.
- New tests: a redirect during a full-auto load is allowed, and the same request
  after the load settles is cancelled and raises the approval card; a refused
  (deny-list) full-auto navigation also resets the remembered mode, so a later
  request cannot inherit it (`apps/desktop/src/browser-view.test.ts`).

Verification for the merge: targeted vitest (bridge, browser-view, browser-cdp,
server bridge, policy, extra) passes; `pnpm check` is clean apart from pre-existing
warnings. The two browser e2e specs still expected the private-origin card in full
auto; they now assert the opposite (no card, page loads, submit/password still ask)
and both pass locally. The remaining CI e2e failures (`lsp-ui`, `round3-shots`,
`sidebar-nesting`) fail identically on unmodified `main`.
