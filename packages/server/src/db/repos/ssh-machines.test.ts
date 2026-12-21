import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../index.js';
import { createSshMachinesRepo, newMachineId, toMachine } from './ssh-machines.js';

const ISO = '2026-12-21T10:00:00.000Z';
const roots: string[] = [];

/** A fresh database file per test, removed with its directory after the test. */
function databasePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'tuffcode-ssh-machines-'));
  roots.push(root);
  return join(root, 'tuffcode.db');
}

function open(file: string) {
  const db = openDb(file);
  migrate(db);
  return { db, repo: createSshMachinesRepo(db), projects: undefined };
}

function create(repo: ReturnType<typeof createSshMachinesRepo>, label = 'vps one') {
  return repo.create({
    id: newMachineId(),
    label,
    host: '203.0.113.10',
    port: 22,
    username: 'deploy',
    authMethod: 'key',
    keySource: 'text',
    keyPath: null,
    secretRef: `ssh:sec_${label}`,
    hasPassphrase: true,
    platform: 'linux',
    now: ISO,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ssh machines repo', () => {
  it('creates, lists and reads a machine back', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      expect(machine.id).toMatch(/^mach_[0-9a-f]{16}$/);
      expect(machine.authMethod).toBe('key');
      expect(machine.keySource).toBe('text');
      expect(machine.hasPassphrase).toBe(true);
      expect(machine.hostKeyFingerprint).toBeNull();
      expect(repo.get(machine.id)).toEqual(machine);
      expect(repo.list()).toHaveLength(1);
      expect(repo.list()[0]?.label).toBe('vps one');
      void db;
    } finally {
      db.close();
    }
  });

  it('applies migration 23 exactly once across a reopen of an older database', () => {
    const file = databasePath();
    const first = open(file);
    const machine = create(first.repo);
    first.db.close();

    const reopened = open(file);
    try {
      expect(reopened.repo.get(machine.id)?.label).toBe('vps one');
    } finally {
      reopened.db.close();
    }
  });

  it('updates only the fields the caller passes and keeps the rest', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      const updated = repo.updateMeta(machine.id, { label: 'renamed', port: 2222 }, ISO);
      expect(updated.label).toBe('renamed');
      expect(updated.port).toBe(2222);
      expect(updated.host).toBe('203.0.113.10');
      expect(updated.username).toBe('deploy');
      expect(updated.keySource).toBe('text');
      expect(updated.hasPassphrase).toBe(true);
    } finally {
      db.close();
    }
  });

  it('clears key material only through the explicit flag', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      const preserved = repo.updateMeta(machine.id, { label: 'still key' }, ISO);
      expect(preserved.keySource).toBe('text');
      const cleared = repo.updateMeta(
        machine.id,
        { authMethod: 'password', clearKeyMaterial: true, hasPassphrase: false },
        ISO,
      );
      expect(cleared.keySource).toBeNull();
      expect(cleared.keyPath).toBeNull();
      expect(cleared.authMethod).toBe('password');
      expect(cleared.hasPassphrase).toBe(false);
    } finally {
      db.close();
    }
  });

  it('stores, reads back and clears the host key fingerprint', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      repo.setHostKey(machine.id, 'SHA256:abcdef', ISO);
      expect(repo.get(machine.id)?.hostKeyFingerprint).toBe('SHA256:abcdef');
      repo.clearHostKey(machine.id, ISO);
      expect(repo.get(machine.id)?.hostKeyFingerprint).toBeNull();
    } finally {
      db.close();
    }
  });

  it('counts projects referencing the machine and removes an unreferenced one', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      expect(repo.projectCount(machine.id)).toBe(0);
      const insertProject = db.prepare(
        'INSERT INTO projects (id, name, path, default_branch, created_at, last_opened_at, machine_id) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      );
      insertProject.run('proj_1', 'remote app', '/srv/app', 'main', ISO, machine.id);
      expect(repo.projectCount(machine.id)).toBe(1);
      // The handler refuses while a project references the machine; the row goes once
      // the reference is gone.
      db.prepare('DELETE FROM projects WHERE id = ?').run('proj_1');
      repo.remove(machine.id);
      expect(repo.get(machine.id)).toBeUndefined();
      expect(repo.list()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('maps a machine to the wire view without any secret value', () => {
    const { db, repo } = open(databasePath());
    try {
      const machine = create(repo);
      const view = toMachine(machine, { hasPassword: false, hasKeyText: true });
      expect(view.hasPassword).toBe(false);
      expect(view.hasKeyText).toBe(true);
      expect(view.hasPassphrase).toBe(true);
      expect(JSON.stringify(view)).not.toContain('password');
      expect(JSON.stringify(view)).not.toContain('keyText');
    } finally {
      db.close();
    }
  });
});
