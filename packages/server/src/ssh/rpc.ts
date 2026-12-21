import type { Machine } from '@tuffcode/contracts';
import type { Logger } from '@tuffcode/shared';
import { toLongPath } from '@tuffcode/shared';
import { existsSync } from 'node:fs';
import { conflict, notFound, RpcError } from '../errors.js';
import type { SshMachinesRepo } from '../db/repos/ssh-machines.js';
import { newMachineId, toMachine } from '../db/repos/ssh-machines.js';
import type { RpcHandler, RpcHandlers } from '../rpc.js';
import type { Secrets } from '../secrets/bridge.js';
import { bundleKey, bundleShape, decodeBundle, encodeBundle } from './bundle.js';
import type { SshPool } from './pool.js';
import { HostKeyChangedError, SshConnectError } from './pool.js';

/**
 * The `machines.*` handlers. Desktop-only: nothing here joins the remote policy
 * allowlist for paired devices. Secret values go through the secrets bridge under the
 * machine's bundle key and never reach a row, a log, an event or a result.
 */

export interface MachineHandlerDeps {
  machines: SshMachinesRepo;
  pool: SshPool;
  secrets: Secrets;
  logger?: Logger;
}

interface AddMachineParams {
  label: string;
  host: string;
  port?: number;
  username: string;
  authMethod: 'password' | 'key';
  password?: string;
  keyText?: string;
  keyPath?: string;
  passphrase?: string;
}

interface UpdateMachineParams {
  id: string;
  label?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  keyText?: string;
  keyPath?: string;
  passphrase?: string;
}

/** The wire view of one machine: the row plus the shape of its stored bundle. */
async function machineView(
  machines: SshMachinesRepo,
  secrets: Secrets,
  id: string,
): Promise<Machine> {
  const machine = machines.get(id);
  if (machine === undefined) throw notFound('machine not found');
  const bundle = decodeBundle(await secrets.get(bundleKey(machine.id)).catch(() => null));
  return toMachine(machine, bundleShape(bundle));
}

/**
 * Maps pool failures to the matching contract error without leaking a secret. A
 * changed host key carries the stored and seen fingerprints in its details.
 */
function mapSshError(error: unknown, machineId: string): RpcError {
  if (error instanceof HostKeyChangedError) {
    return new RpcError('host-key-changed', error.message, {
      machineId: machineId,
      stored: error.stored,
      seen: error.seen,
    });
  }
  if (error instanceof SshConnectError) return new RpcError('bad-request', error.message);
  if (error instanceof RpcError) return error;
  return new RpcError(
    'bad-request',
    error instanceof Error ? error.message : 'the machine could not be reached',
  );
}

export function createMachineHandlers(deps: MachineHandlerDeps): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  const { machines, pool, secrets, logger } = deps;

  handlers.set(
    'machines.list',
    async () => {
      const views: Machine[] = [];
      for (const machine of machines.list()) {
        const bundle = decodeBundle(await secrets.get(bundleKey(machine.id)).catch(() => null));
        views.push(toMachine(machine, bundleShape(bundle)));
      }
      return { machines: views };
    },
  );

  handlers.set('machines.add', async (raw) => {
    const params = raw as AddMachineParams;
    const port = params.port ?? 22;
    if (params.authMethod === 'password' && (params.password ?? '').length === 0) {
      throw new RpcError('bad-request', 'a password machine needs a password');
    }
    if (params.authMethod === 'key' && (params.keyText ?? params.keyPath ?? '').length === 0) {
      throw new RpcError('bad-request', 'a key machine needs key text or a key path');
    }
    // A long user path needs the Windows extended-length prefix before any fs call.
    const keyPath = params.keyPath === undefined ? undefined : toLongPath(params.keyPath);
    if (
      params.authMethod === 'key' &&
      params.keyText === undefined &&
      keyPath !== undefined &&
      !existsSync(keyPath)
    ) {
      throw new RpcError('bad-request', `key file does not exist: ${keyPath}`);
    }
    // Connect first: a machine row is never saved blind.
    const probe = await pool
      .probe({
        host: params.host,
        port: port,
        username: params.username,
        ...(params.authMethod === 'password'
          ? { password: params.password ?? '' }
          : params.keyText !== undefined
            ? {
                keyText: params.keyText,
                ...(params.passphrase === undefined ? {} : { passphrase: params.passphrase }),
              }
            : {
                keyPath: keyPath,
                ...(params.passphrase === undefined ? {} : { passphrase: params.passphrase }),
              }),
      })
      .catch((error: unknown) => {
        throw mapSshError(error, '');
      });
    const id = newMachineId();
    const bundle = {
      ...(params.authMethod === 'password' && params.password !== undefined
        ? { password: params.password }
        : {}),
      ...(params.authMethod === 'key' && params.keyText !== undefined
        ? { keyText: params.keyText }
        : {}),
      ...(params.passphrase !== undefined && params.passphrase.length > 0
        ? { passphrase: params.passphrase }
        : {}),
    };
    // The write must succeed before the row exists, so a machine is never stored
    // without its credential.
    try {
      await secrets.set(bundleKey(id), encodeBundle(bundle));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'the credential could not be stored';
      throw new RpcError('bad-request', message);
    }
    const created = machines.create({
      id: id,
      label: params.label,
      host: params.host,
      port: port,
      username: params.username,
      authMethod: params.authMethod,
      keySource:
        params.authMethod === 'key' ? (params.keyText !== undefined ? 'text' : 'file') : null,
      keyPath: params.authMethod === 'key' ? (keyPath ?? null) : null,
      secretRef: id,
      hasPassphrase: (params.passphrase ?? '').length > 0,
      platform: probe.platform,
      now: new Date().toISOString(),
    });
    machines.setHostKey(id, probe.hostKeyFingerprint, created.updatedAt);
    return machineView(machines, secrets, id);
  });

  handlers.set('machines.update', async (raw) => {
    const params = raw as UpdateMachineParams;
    const machine = machines.get(params.id);
    if (machine === undefined) throw notFound('machine not found');
    const bundle = decodeBundle(await secrets.get(bundleKey(machine.id)).catch(() => null));
    // An empty string clears the stored value; a non-empty string replaces it; absent
    // leaves it untouched.
    const nextBundle = {
      password:
        params.password === undefined
          ? bundle.password
          : params.password.length === 0
            ? undefined
            : params.password,
      keyText:
        params.keyText === undefined
          ? bundle.keyText
          : params.keyText.length === 0
            ? undefined
            : params.keyText,
      passphrase:
        params.passphrase === undefined
          ? bundle.passphrase
          : params.passphrase.length === 0
            ? undefined
            : params.passphrase,
    };
    const meta: Parameters<SshMachinesRepo['updateMeta']>[1] = {};
    if (params.label !== undefined) meta.label = params.label;
    if (params.host !== undefined) meta.host = params.host;
    if (params.port !== undefined) meta.port = params.port;
    if (params.username !== undefined) meta.username = params.username;
    if (params.keyPath !== undefined) {
      // A long user path needs the Windows extended-length prefix before any fs call.
      meta.keyPath = params.keyPath.length === 0 ? null : toLongPath(params.keyPath);
      if (params.keyPath.length === 0) meta.keySource = null;
    }
    if (params.password !== undefined || params.keyText !== undefined || params.passphrase !== undefined) {
      // A credential change invalidates the recorded trust; the next connect verifies
      // again. A cleared key text removes the key material from the row as well.
      meta.hasPassphrase = (nextBundle.passphrase ?? '').length > 0;
      if (params.keyText !== undefined && (nextBundle.keyText ?? '').length === 0) {
        meta.clearKeyMaterial = true;
      }
    }
    try {
      await secrets.set(bundleKey(machine.id), encodeBundle(nextBundle));
    } catch (error) {
      throw new RpcError(
        'bad-request',
        error instanceof Error ? error.message : 'the credential could not be stored',
      );
    }
    machines.updateMeta(machine.id, meta, new Date().toISOString());
    // A different host invalidates the recorded trust: the fingerprint belongs to the
    // old host key, so the next connect verifies from scratch.
    if (params.host !== undefined && params.host !== machine.host) {
      machines.clearHostKey(machine.id, new Date().toISOString());
    }
    return machineView(machines, secrets, machine.id);
  });

  handlers.set('machines.remove', async (raw) => {
    const params = raw as { id: string };
    const machine = machines.get(params.id);
    if (machine === undefined) throw notFound('machine not found');
    const count = machines.projectCount(machine.id);
    if (count > 0) {
      throw conflict(
        `machine ${machine.label} still has ${count} project(s) on it; remove them first`,
      );
    }
    machines.remove(machine.id);
    // Clear the bundle after the row is gone; without a row nothing reads it again.
    try {
      await secrets.set(bundleKey(machine.id), '');
    } catch (error) {
      logger?.warn('the stored credential could not be cleared after the machine was removed', {
        machineId: machine.id,
        message: error instanceof Error ? error.message : 'unknown secrets error',
      });
    }
    pool.disposeMachine(machine.id);
    return {};
  });

  handlers.set('machines.test', async (raw) => {
    const params = raw as { id: string };
    const machine = machines.get(params.id);
    if (machine === undefined) throw notFound('machine not found');
    try {
      return await pool.verify(machine.id);
    } catch (error) {
      throw mapSshError(error, machine.id);
    }
  });

  handlers.set('machines.retrust', async (raw) => {
    const params = raw as { id: string; confirm: true };
    const machine = machines.get(params.id);
    if (machine === undefined) throw notFound('machine not found');
    machines.clearHostKey(machine.id, new Date().toISOString());
    pool.disposeMachine(machine.id);
    return {};
  });

  return handlers;
}
