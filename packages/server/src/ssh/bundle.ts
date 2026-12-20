/**
 * The secret bundle of one machine: one JSON document under one secret-bridge key, the
 * same pattern MCP uses for its OAuth token bundle. The password, the key text and the
 * passphrase live here and nowhere else: not in SQLite, not in a log, not in an event,
 * not in an RPC result. The row keeps only the credential shape.
 */

export interface SshSecretBundle {
  password?: string;
  keyText?: string;
  passphrase?: string;
}

/** The secret-bridge key under which one machine's bundle is stored. */
export function bundleKey(machineId: string): string {
  return `ssh:${machineId}`;
}

/** The stored form. An empty string clears the bundle. */
export function encodeBundle(bundle: SshSecretBundle): string {
  return JSON.stringify(bundle);
}

/**
 * Parses the stored bundle. A missing or malformed document reads as no bundle, so a
 * machine whose secret was cleared reports no credential instead of throwing.
 */
export function decodeBundle(raw: string | null | undefined): SshSecretBundle {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const record = parsed as Record<string, unknown>;
  const bundle: SshSecretBundle = {};
  if (typeof record.password === 'string' && record.password.length > 0) {
    bundle.password = record.password;
  }
  if (typeof record.keyText === 'string' && record.keyText.length > 0) {
    bundle.keyText = record.keyText;
  }
  if (typeof record.passphrase === 'string' && record.passphrase.length > 0) {
    bundle.passphrase = record.passphrase;
  }
  return bundle;
}

/** The shape of the stored bundle, for the wire view (`hasPassword`, `hasKeyText`). */
export function bundleShape(
  bundle: SshSecretBundle,
): { hasPassword: boolean; hasKeyText: boolean } {
  return {
    hasPassword: typeof bundle.password === 'string' && bundle.password.length > 0,
    hasKeyText: typeof bundle.keyText === 'string' && bundle.keyText.length > 0,
  };
}
