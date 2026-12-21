import type { DatabaseSync } from 'node:sqlite';
import type { Machine } from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import { asRow, boolean, integer, nullableText, text, type SqlRow } from '../rows.js';

/**
 * One row of `ssh_machines`. `secretRef` names the JSON bundle under the secret bridge
 * (`ssh:<machineId>`); the password, the key text and the passphrase never live here.
 */
export interface SshMachineRecord {
  id: string;
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'key';
  keySource: 'text' | 'file' | null;
  keyPath: string | null;
  secretRef: string;
  hasPassphrase: boolean;
  hostKeyFingerprint: string | null;
  platform: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSshMachineInput {
  id: string;
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'key';
  keySource: 'text' | 'file' | null;
  keyPath: string | null;
  secretRef: string;
  hasPassphrase: boolean;
  platform: string | null;
  now: string;
}

export interface UpdateSshMachineInput {
  label?: string;
  host?: string;
  port?: number;
  username?: string;
  authMethod?: 'password' | 'key';
  keySource?: 'text' | 'file' | null;
  keyPath?: string | null;
  /** Clears the stored key material (key_source and key_path); used when auth moves to a password. */
  clearKeyMaterial?: boolean;
  hasPassphrase?: boolean;
}

export interface SshMachinesRepo {
  list(): SshMachineRecord[];
  get(id: string): SshMachineRecord | undefined;
  create(input: CreateSshMachineInput): SshMachineRecord;
  updateMeta(id: string, meta: UpdateSshMachineInput, now: string): SshMachineRecord;
  /** Stores the OpenSSH display fingerprint after a successful connect. */
  setHostKey(id: string, fingerprint: string, now: string): void;
  /** Clears the fingerprint so the next connect re-trusts (after a host key change). */
  clearHostKey(id: string, now: string): void;
  /** Stores the remote platform after a successful connect, when the probe missed it. */
  setPlatform(id: string, platform: string, now: string): void;
  remove(id: string): void;
  /** How many projects still point at the machine; a remove refuses while this is above zero. */
  projectCount(id: string): number;
}

const MACHINE_COLUMNS =
  'id, label, host, port, username, auth_method, key_source, key_path, secret_ref, has_passphrase, host_key_fingerprint, platform, created_at, updated_at';

function mapMachine(row: SqlRow): SshMachineRecord {
  return {
    id: text(row, 'id'),
    label: text(row, 'label'),
    host: text(row, 'host'),
    port: integer(row, 'port'),
    username: text(row, 'username'),
    authMethod: text(row, 'auth_method') === 'key' ? 'key' : 'password',
    keySource: nullableText(row, 'key_source') === 'text' ? 'text' : nullableText(row, 'key_source') === 'file' ? 'file' : null,
    keyPath: nullableText(row, 'key_path'),
    secretRef: text(row, 'secret_ref'),
    hasPassphrase: boolean(row, 'has_passphrase'),
    hostKeyFingerprint: nullableText(row, 'host_key_fingerprint'),
    platform: nullableText(row, 'platform'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

/** The wire view of a machine. Secret values never appear; only their presence. */
export function toMachine(machine: SshMachineRecord, bundleShape: { hasPassword: boolean; hasKeyText: boolean }): Machine {
  return {
    id: machine.id,
    label: machine.label,
    host: machine.host,
    port: machine.port,
    username: machine.username,
    authMethod: machine.authMethod,
    keySource: machine.keySource,
    keyPath: machine.keyPath,
    hasPassword: bundleShape.hasPassword,
    hasKeyText: bundleShape.hasKeyText,
    hasPassphrase: machine.hasPassphrase,
    hostKeyFingerprint: machine.hostKeyFingerprint,
    platform: machine.platform,
    createdAt: machine.createdAt,
    updatedAt: machine.updatedAt,
  };
}

export function newMachineId(): string {
  return newId('mach');
}

export function createSshMachinesRepo(db: DatabaseSync): SshMachinesRepo {
  const insert = db.prepare(
    `INSERT INTO ssh_machines (id, label, host, port, username, auth_method, key_source, key_path, secret_ref, has_passphrase, host_key_fingerprint, platform, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  );
  const selectOne = db.prepare(`SELECT ${MACHINE_COLUMNS} FROM ssh_machines WHERE id = ?`);
  const selectAll = db.prepare(
    `SELECT ${MACHINE_COLUMNS} FROM ssh_machines ORDER BY created_at ASC, rowid ASC`,
  );
  const selectProjectCount = db.prepare('SELECT COUNT(*) AS count FROM projects WHERE machine_id = ?');
  const updateMetaRow = db.prepare(
    `UPDATE ssh_machines SET
       label = COALESCE(?, label),
       host = COALESCE(?, host),
       port = COALESCE(?, port),
       username = COALESCE(?, username),
       auth_method = COALESCE(?, auth_method),
       key_source = CASE WHEN ? THEN NULL ELSE COALESCE(?, key_source) END,
       key_path = CASE WHEN ? THEN NULL ELSE COALESCE(?, key_path) END,
       has_passphrase = COALESCE(?, has_passphrase),
       updated_at = ?
     WHERE id = ?`,
  );
  const setHostKeyRow = db.prepare(
    'UPDATE ssh_machines SET host_key_fingerprint = ?, updated_at = ? WHERE id = ?',
  );
  const clearHostKeyRow = db.prepare(
    'UPDATE ssh_machines SET host_key_fingerprint = NULL, updated_at = ? WHERE id = ?',
  );
  const setPlatformRow = db.prepare(
    'UPDATE ssh_machines SET platform = ?, updated_at = ? WHERE id = ?',
  );
  const removeRow = db.prepare('DELETE FROM ssh_machines WHERE id = ?');

  function get(id: string): SshMachineRecord | undefined {
    const row = selectOne.get(id);
    return row === undefined ? undefined : mapMachine(asRow(row));
  }

  return {
    list: () => selectAll.all().map((row) => mapMachine(asRow(row))),
    get,
    create: (input) => {
      insert.run(
        input.id,
        input.label,
        input.host,
        input.port,
        input.username,
        input.authMethod,
        input.keySource,
        input.keyPath,
        input.secretRef,
        input.hasPassphrase ? 1 : 0,
        input.platform,
        input.now,
        input.now,
      );
      const created = get(input.id);
      if (created === undefined) throw new Error('ssh machine insert did not persist');
      return created;
    },
    updateMeta: (id, meta, now) => {
      // Every field keeps its old value when the caller leaves it out; key material is
      // replaced together and cleared only through the explicit clear flag.
      const clearKey = meta.clearKeyMaterial === true;
      updateMetaRow.run(
        meta.label ?? null,
        meta.host ?? null,
        meta.port ?? null,
        meta.username ?? null,
        meta.authMethod ?? null,
        clearKey ? 1 : 0,
        meta.keySource ?? null,
        clearKey ? 1 : 0,
        meta.keyPath ?? null,
        meta.hasPassphrase === undefined ? null : meta.hasPassphrase ? 1 : 0,
        now,
        id,
      );
      const updated = get(id);
      if (updated === undefined) throw new Error('ssh machine update did not persist');
      return updated;
    },
    setHostKey: (id, fingerprint, now) => {
      setHostKeyRow.run(fingerprint, now, id);
    },
    clearHostKey: (id, now) => {
      clearHostKeyRow.run(now, id);
    },
    setPlatform: (id, platform, now) => {
      setPlatformRow.run(platform, now, id);
    },
    remove: (id) => {
      removeRow.run(id);
    },
    projectCount: (id) => {
      const row = selectProjectCount.get(id);
      if (row === undefined) return 0;
      return integer(asRow(row), 'count');
    },
  };
}
