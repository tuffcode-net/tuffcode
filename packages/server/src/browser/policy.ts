import { lookup } from 'node:dns/promises';
import type { BrowserSettings, PermissionMode } from '@tuffcode/contracts';
import {
  BROWSER_APPROVAL_TTL_MS,
  activeApprovals,
  approvalActive,
  isPrivateDestination,
  originOf,
  type BrowserApproval,
  type BrowserHostLookup,
} from '@tuffcode/shared';

const systemLookup: BrowserHostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export type BrowserOriginDecision = 'allow' | 'deny' | 'approve';

export interface BrowserOriginRequest {
  url: string;
  mode: PermissionMode;
  /** True when the user typed this origin in the pane rather than the agent. */
  userInitiated: boolean;
  settings: BrowserSettings;
  now?: number;
  /** DNS resolver; tests inject one instead of using the system resolver. */
  resolve?: BrowserHostLookup;
}

/**
 * The browser's origin boundary. `web_fetch` refuses private hosts; the browser must
 * reach them (dev servers are the point). The deny list wins over everything, and the
 * allow list skips the private check. A public name that resolves into the LAN is
 * private too. In full auto the agent navigates freely, including into the private
 * network, so a remembered approval is not needed there; in the other modes a private
 * origin still asks unless the user typed that origin in the pane or an approval is
 * live. Read-only denies agent navigation into the private network outright.
 *
 * This is the documented, mode-aware reference for the rule, kept in lockstep with the
 * desktop's `browserNavigationDecision` (apps/desktop/src/browser-view.ts), which is the
 * live gate that actually raises the approval card. Do not assume this function is the
 * authority at runtime; the two must stay in sync.
 */
export async function decideBrowserOrigin(
  request: BrowserOriginRequest,
): Promise<BrowserOriginDecision> {
  const origin = originOf(request.url);
  if (origin === null) return 'deny';
  if (request.settings.deniedOrigins.includes(origin)) return 'deny';
  if (request.settings.allowedOrigins.includes(origin)) return 'allow';
  if (request.userInitiated) return 'allow';
  const host = new URL(request.url).hostname;
  const isPrivate = await isPrivateDestination(host, request.resolve ?? systemLookup);
  if (!isPrivate) return 'allow';
  if (request.mode === 'full-auto') return 'allow';
  const now = request.now ?? Date.now();
  if (hasActiveApproval(request.settings, origin, now)) return 'allow';
  return request.mode === 'read-only' ? 'deny' : 'approve';
}

/** True while a remembered approval for this exact origin has not expired. */
export function hasActiveApproval(
  settings: BrowserSettings,
  origin: string,
  now: number,
): boolean {
  return settings.approvals.some(
    (approval) => approval.origin === origin && approvalActive(approval, now),
  );
}

/** Approvals the Settings screen should show: live ones, soonest expiry first. */
export function activeBrowserApprovals(
  settings: BrowserSettings,
  now: number = Date.now(),
): BrowserApproval[] {
  return activeApprovals(settings.approvals, now);
}

/** Adds or refreshes the approval for one origin and drops every expired entry. */
export function rememberApproval(
  settings: BrowserSettings,
  origin: string,
  now: number = Date.now(),
  ttlMs: number = BROWSER_APPROVAL_TTL_MS,
): BrowserSettings {
  const kept = activeApprovals(settings.approvals, now).filter(
    (approval) => approval.origin !== origin,
  );
  return {
    ...settings,
    approvals: [
      ...kept,
      {
        origin,
        approvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      },
    ],
  };
}

/** Removes the remembered approval for one origin. */
export function revokeApproval(settings: BrowserSettings, origin: string): BrowserSettings {
  const approvals = settings.approvals.filter((approval) => approval.origin !== origin);
  return approvals.length === settings.approvals.length ? settings : { ...settings, approvals };
}

/** Drops expired approvals; returns the same object when nothing changed. */
export function pruneApprovals(
  settings: BrowserSettings,
  now: number = Date.now(),
): BrowserSettings {
  const approvals = activeApprovals(settings.approvals, now);
  return approvals.length === settings.approvals.length ? settings : { ...settings, approvals };
}
