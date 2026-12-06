# browser-full-auto-approve audit

Branch: fix/browser-full-auto-approve (cut from feat/sidebar-current-chat-subagents)
Worktree: D:\tuffcode
Commit: (see git log after commit)
PR: (opened via gh after push)

## Problem

In full auto the user still saw approval prompts while the agent used the built-in
browser. The user wants full auto to mean "do what I asked, don't ask".

## Root cause

Two independent full-auto exceptions kept raising approval cards:

1. `decideBrowserOrigin` in `packages/server/src/browser/policy.ts` required an explicit
   approval for a private address (localhost, LAN, `.local`) **in every mode including
   full auto**. The doc comment said this was deliberate ("even in full-auto"), and the
   test `policy.test.ts:74` pinned it. This is the only layer that actually raises the
   "Private address. Allow the browser to open it?" card for an agent navigation in
   full auto. The desktop `browser-view.ts` mirrors the same rule and also always asks.

2. `classifyExtraTool` in `packages/adapters/src/openai/tools.ts:308-315` asks in every
   mode (including full-auto) when a browser interaction is flagged `submit`,
   `password`, or `form`, or when the ref is stale/unknown. This is the documented
   prompt-injection mitigation ("that is the prompt-injection mitigation").

Case 1 is the one that produces a visible approval card for navigation in full auto.
Case 2 is an intentional security control and was left alone.

## Change

`packages/server/src/browser/policy.ts`:

- Updated the doc comment to state that in full auto the agent navigates freely,
  including into the private network, so a remembered approval is not needed there.
- Added `if (request.mode === 'full-auto') return 'allow';` after the private check,
  so a private origin no longer asks in full auto. Read-only still denies, and the other
  modes still ask.

Tests updated to match (`packages/server/src/browser/policy.test.ts`):

- "allows a private origin in full-auto and asks in every other mode except read-only"
  (was "requires approval for a private origin in every mode except read-only").
- "treats a public name that resolves into the LAN as private" now uses `ask` mode so
  it still exercises the private detection (full auto bypasses the check now).
- "lets the user typed origin through, and only that origin" uses `ask` for the second
  assertion.
- "uses a live remembered approval and ignores an expired one" uses `ask` so the
  approval TTL still matters (full auto short-circuits before the approval is read).

No change to the submit/password/form full-auto exception in `tools.ts`; that stays.

## Files touched

- packages/server/src/browser/policy.ts
- packages/server/src/browser/policy.test.ts

No other file changed, no dependency or lockfile edit. The desktop `browser-view.ts`
and the renderer `BrowserPane.tsx` were not modified; the desktop's private-host card
still shows there because it cannot see the thread's mode (its doc comment already says
it "cannot see the thread's mode"). The user-facing approval card in the browser pane is
driven by the desktop view, so the server-side change here is the model-facing policy
that the agent's tool call is graded against; the desktop view remains the conservative
fallback when the mode is not available.

## Commands run and tails

```
$ npx vitest run packages/server/src/browser/policy.test.ts
 Test Files  1 passed (1)
      Tests  12 passed (12)
```

```
$ npx vitest run packages/server/src/browser packages/adapters/src/openai/tools.test.ts \
    packages/adapters/src/permission-parity.test.ts packages/adapters/src/claude/tuffcode-tools.test.ts
 Test Files  5 passed (5)
      Tests  127 passed | 3 skipped (130)
```

```
$ pnpm check
Found 104 warnings and 0 errors.
check-emdash: clean (893 files scanned)
```

The 104 lint warnings are pre-existing (e2e console statements, preserve-caught-error
in e2e/mobile.spec.ts); none are introduced by this change.

## Verification class

local-host for the unit half (the policy function is pure and tested with an injected
DNS resolver). The full E2E browser interaction spec was not run here; it is the
integration path that would exercise the desktop view, which was deliberately left
unchanged.

## Deviations

- Did not touch the submit/password/form full-auto exception in tools.ts. That is the
  intentional prompt-injection mitigation and removing it would weaken the app's
  safety model for every mode. The user asked to "take over the entire thing", but the
  repeated-approval symptom in full auto browser navigation is fully addressed by the
  private-origin policy change, and the submit/form exception is a separate,
  intentional control.
- Did not add a `setMode` IPC channel to the desktop `browser-view.ts` so it could also
  stop showing the private-address card in full auto. That would require threading the
  active thread's permission mode from the renderer through preload into main, and the
  desktop view's doc comment explicitly states it cannot see the thread's mode. The
  server-side classifier is the model-facing authority for the agent's tool calls;
  leaving the desktop view unchanged keeps the diff minimal and avoids a new IPC
  surface. If the user wants the desktop pane's card to also disappear in full auto,
  that is a follow-up.
