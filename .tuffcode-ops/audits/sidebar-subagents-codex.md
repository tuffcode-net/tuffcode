# Sidebar subagent visibility audit

## Files touched

- `apps/web/src/components/sidebar/Sidebar.tsx`
- `apps/web/src/components/sidebar/SidebarList.tsx`
- `apps/web/src/components/sidebar/sidebar-model.ts`
- `apps/web/src/components/sidebar/sidebar-model.test.ts`

## Commands and output tails

- `pnpm exec vitest run apps/web/src/components/sidebar/sidebar-model.test.ts`
  - `1 passed`, `40 tests passed`
- `pnpm --filter @tuffcode/web typecheck`
  - `tsc --noEmit -p tsconfig.json`, exit 0
- `pnpm check`
  - Typecheck completed for all workspace packages
  - Lint completed with `104 warnings and 0 errors`
  - `check-emdash: clean (891 files scanned)`
- `git diff --check`
  - No whitespace errors

## Deviations

- The review found and fixed an unstable subagent selector that created a fresh array for every store snapshot.
- Added model coverage for settled subagents on the active thread and live subagents on inactive threads.

## Not verified

- Browser or end-to-end interaction was not run. The focused model tests and package typecheck cover the changed logic and wiring.
