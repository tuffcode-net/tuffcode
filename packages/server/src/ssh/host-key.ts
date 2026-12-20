import { createHash } from 'node:crypto';

/**
 * Host key trust-on-first-use. ssh2 verifies nothing by default (no `hostVerifier`
 * means any host key is accepted), so the pool always passes `hostVerifier` and the
 * decision below is the only way a fingerprint is accepted, recorded or refused.
 */

/** The OpenSSH display form: `SHA256:` plus unpadded base64url of the SHA-256 digest. */
export function hostKeyFingerprint(key: Buffer): string {
  const digest = createHash('sha256').update(key).digest();
  const base64url = digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `SHA256:${base64url}`;
}

/**
 * Pure decision for one connect. A machine that has never connected records the
 * fingerprint it saw; a matching fingerprint is accepted; a different one refuses the
 * connect so a changed host key never silently passes. `machines.retrust` is the
 * deliberate way back.
 */
export function hostKeyDecision(
  stored: string | undefined,
  seen: string,
): 'accept' | 'record' | 'refuse' {
  if (stored === undefined || stored === null || stored.length === 0) return 'record';
  return stored === seen ? 'accept' : 'refuse';
}
