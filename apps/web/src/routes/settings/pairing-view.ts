import type { PairCreateResult, RemoteSettings } from '@tuffcode/contracts';
import { encode, type QrCodeGenerateResult } from 'uqr';

/**
 * Mirrors `PAIRING_CREATE_LIMIT` and `RATE_WINDOW_MS` in `packages/server/src/http.ts`.
 * The server is the authority; this copy only keeps the Refresh button from walking
 * into a 429 after the twentieth code inside one fixed window.
 */
export const PAIRING_CREATE_LIMIT = 20;
export const PAIRING_CREATE_WINDOW_MS = 60_000;

export const PAIRING_SAVE_FIRST_MESSAGE =
  'Save the remote access settings first. Pairing reads the saved settings, so turn on remote access and press Save before creating a link.';

/** A non-2xx answer from the local server, with the `error` code it wrote. */
export class RemoteRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = 'RemoteRequestError';
    this.status = status;
    this.code = code;
  }
}

export interface PairingQr {
  /** Width and height in modules, quiet zone included. */
  size: number;
  /** One SVG path covering every dark module, in module units. */
  path: string;
}

/**
 * Encodes the absolute pairing URL, never the bare code: the claim page only reads
 * `/pair` plus a `code` query (`apps/web/src/pairing.ts`). Returns null when the
 * address is longer than the largest QR symbol, so a misconfigured address degrades
 * to the text and Copy link instead of throwing through the settings route.
 */
export function pairingQr(url: string): PairingQr | null {
  let encoded: QrCodeGenerateResult;
  try {
    encoded = encode(url, { ecc: 'M', border: 4 });
  } catch {
    return null;
  }
  const { data, size } = encoded;
  const runs: string[] = [];
  for (let y = 0; y < size; y += 1) {
    const row = data[y] ?? [];
    let x = 0;
    while (x < size) {
      if (row[x] !== true) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && row[x] === true) x += 1;
      runs.push(`M${start} ${y}h${x - start}v1H${start}z`);
    }
  }
  return { size, path: runs.join('') };
}

export function pairingRemainingMs(expiresAt: string, nowMs: number): number {
  const end = Date.parse(expiresAt);
  if (Number.isNaN(end)) return 0;
  return Math.max(0, end - nowMs);
}

/**
 * The one place that decides whether a pairing is still usable. Rendering and the
 * one second tick both read it, so an expired code leaves the DOM even if a state
 * update has not run yet.
 */
export function livePairing(
  pairing: PairCreateResult | null,
  nowMs: number,
): PairCreateResult | null {
  if (pairing === null) return null;
  return pairingRemainingMs(pairing.expiresAt, nowMs) > 0 ? pairing : null;
}

export function formatPairingCountdown(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Fixed window starting at the first code, matching the server limiter. */
export interface PairingBudget {
  windowStart: number;
  count: number;
}

export function pairingBudgetAfterCreate(
  budget: PairingBudget | null,
  nowMs: number,
): PairingBudget {
  if (budget === null || nowMs - budget.windowStart >= PAIRING_CREATE_WINDOW_MS) {
    return { windowStart: nowMs, count: 1 };
  }
  return { windowStart: budget.windowStart, count: budget.count + 1 };
}

export function pairingCreateWaitMs(budget: PairingBudget | null, nowMs: number): number {
  if (budget === null || budget.count < PAIRING_CREATE_LIMIT) return 0;
  return Math.max(0, budget.windowStart + PAIRING_CREATE_WINDOW_MS - nowMs);
}

export function pairingErrorMessage(
  error: unknown,
  fallback = 'Could not create a pairing link.',
): string {
  if (error instanceof RemoteRequestError) {
    if (error.code === 'remote-disabled') return PAIRING_SAVE_FIRST_MESSAGE;
    if (error.status === 429) {
      return 'Too many pairing links in the last minute. Wait a minute, then try again.';
    }
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

const WILDCARD_BINDS = new Set(['0.0.0.0', '::', '[::]']);

/**
 * The settings one click on "Pair device" applies. The bind only moves off loopback, and
 * plain HTTP on the LAN is only accepted when no HTTPS public address is configured.
 */
export function oneClickPairingSettings(remote: RemoteSettings): RemoteSettings {
  const bind = remote.bindHost.trim();
  const wildcard = WILDCARD_BINDS.has(bind);
  const loopback =
    bind === 'localhost' || bind === '::1' || bind === '[::1]' || bind.startsWith('127.');
  const https = remote.publicUrl.trim().startsWith('https://');
  return {
    ...remote,
    enabled: true,
    bindHost: wildcard || !loopback ? remote.bindHost : '0.0.0.0',
    allowInsecureLan: https ? remote.allowInsecureLan : true,
  };
}

/** One line stating what is listening and whether the traffic is encrypted, or null. */
export function pairingListenLine(remote: RemoteSettings): string | null {
  if (!remote.enabled) return null;
  const plain = !remote.publicUrl.trim().startsWith('https://');
  return (
    `Remote access is on, listening on ${remote.bindHost}:${remote.port}.` +
    (plain ? ' Phone traffic on this network is plain HTTP and is not encrypted.' : '')
  );
}
