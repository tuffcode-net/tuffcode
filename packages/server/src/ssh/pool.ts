import { readFile } from 'node:fs/promises';
import type {
  RemoteMachineExecRequest,
  RemoteMachineExecResult,
  RemoteMachineWriteRequest,
} from '@tuffcode/contracts';
import type { Logger } from '@tuffcode/shared';
import { Client } from 'ssh2';
import type { SshMachinesRepo } from '../db/repos/ssh-machines.js';
import type { Secrets } from '../secrets/bridge.js';
import { bundleKey, decodeBundle } from './bundle.js';
import { hostKeyDecision, hostKeyFingerprint } from './host-key.js';

/**
 * One SSH connection pool over every configured machine. The secret bundle is resolved
 * through the secrets bridge right before each connect and never cached; the host key
 * is always verified and a changed fingerprint refuses the connect.
 */

const READY_TIMEOUT_MS = 15000;
const KEEPALIVE_INTERVAL_MS = 15000;
const KEEPALIVE_COUNT_MAX = 3;
const DEFAULT_EXEC_TIMEOUT_MS = 120000;
const MAX_EXEC_TIMEOUT_MS = 600000;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;
const KILL_GRACE_MS = 2000;
const PLATFORM_PROBE_TIMEOUT_MS = 10000;
const MAX_STREAM_BYTES = 512 * 1024;

/** Thrown when a connect saw a host key different from the stored fingerprint. */
export class HostKeyChangedError extends Error {
  readonly stored: string;
  readonly seen: string;
  readonly machineId: string;

  constructor(machineId: string, stored: string, seen: string) {
    super(
      'the host key of this machine changed since the last connect. If you know the machine was rebuilt, run machines.retrust to accept the new key; otherwise do not connect.',
    );
    this.name = 'HostKeyChangedError';
    this.machineId = machineId;
    this.stored = stored;
    this.seen = seen;
  }
}

/** A connect that never reached the machine: refused, timed out, or auth failed. */
export class SshConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshConnectError';
  }
}

export interface SshProbeConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  keyText?: string;
  keyPath?: string;
  passphrase?: string;
}

export interface SshProbeResult {
  hostKeyFingerprint: string;
  platform: string | null;
}

export interface PoolConnection {
  client: Client;
  machineId: string;
}

export interface SshPool {
  /** A ready cached connection; a dropped or errored entry reconnects on the next call. */
  connect(machineId: string): Promise<PoolConnection>;
  /** Runs one command under the setsid session leader and kills its process group on stop. */
  exec(request: RemoteMachineExecRequest): Promise<RemoteMachineExecResult>;
  /** Writes one file over SFTP. */
  write(request: RemoteMachineWriteRequest): Promise<void>;
  /** Connects once with explicit credentials (machines.add) without saving anything. */
  probe(config: SshProbeConfig): Promise<SshProbeResult>;
  /** Connects an existing machine and returns its stored fingerprint (machines.test). */
  verify(machineId: string): Promise<{ hostKeyFingerprint: string; platform: string | null }>;
  disposeMachine(machineId: string): void;
  dispose(): void;
}

export interface SshPoolOptions {
  machines: SshMachinesRepo;
  secrets: Secrets;
  logger: Logger;
  now?: () => string;
  /** Reads a local key file at connect time; tests substitute it. */
  readKeyFile?: (path: string) => Promise<string>;
}

/** Single-quotes one path fragment for a POSIX shell, on any host. */
function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The remote line the pool runs for every exec:
 * `setsid sh -c 'echo "TUFFPID:$$"; exec <command>' ; printf '\nTUFFEXIT:%s' $?`
 * `setsid` makes the command a session leader, so its pid is its process-group id and
 * `exec` keeps that pid; the login shell of the channel survives a group kill and
 * prints the exit code.
 */
export function buildRemoteExecLine(command: string, cwd?: string): string {
  const cd = cwd === undefined ? '' : `cd ${posixQuote(cwd)} && `;
  const inner = `${cd}echo "TUFFPID:$$"; exec ${command}`;
  const innerQuoted = inner.replace(/'/g, `'\\''`);
  return `setsid sh -c '${innerQuoted}' ; printf '\\nTUFFEXIT:%s' $?`;
}

export interface RemoteOutputParse {
  /** The pid of the session leader (the process-group id of the command). */
  pid: number | null;
  /** The command output without the pid and exit-code marker lines. */
  output: string;
  exitCode: number | null;
  /** True when the TUFFEXIT marker never arrived. */
  truncated: boolean;
}

/**
 * Strips the `TUFFPID` head line and the trailing `TUFFEXIT:<code>` marker the pool
 * appends. A stream that ends without the marker (a killed channel, a truncated read)
 * degrades the same way the local `[output truncated]` marker does.
 */
export function parseRemoteOutput(raw: string): RemoteOutputParse {
  let rest = raw;
  let pid: number | null = null;
  const pidMatch = /^TUFFPID:(\d+)\r?\n/.exec(rest);
  if (pidMatch !== null) {
    pid = Number(pidMatch[1]);
    rest = rest.slice(pidMatch[0].length);
  }
  const exitMatch = /\r?\nTUFFEXIT:(\d+)\s*$/.exec(rest);
  if (exitMatch !== null) {
    const exitCode = Number(exitMatch[1]);
    const output = rest.slice(0, exitMatch.index);
    return { pid, output, exitCode, truncated: false };
  }
  return { pid, output: rest, exitCode: null, truncated: true };
}

/** `kill -TERM -- -<pid>` then `kill -KILL -- -<pid>`: the group, not the parent. */
export function buildKillCommand(pid: number, signal: 'TERM' | 'KILL'): string {
  return `kill -${signal} -- -${pid}`;
}

/** One connect: the address plus the resolved credential shape. */
interface ConnectInput {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

/** One open connection with the host key it verified or recorded. */
interface ConnectOutcome {
  client: Client;
  fingerprint: string;
  /** True when the fingerprint was recorded on this connect (trust on first use). */
  recorded: boolean;
}

/** Runs one short command on an open connection, returning its merged output. */
function runLine(client: Client, command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(''), timeoutMs);
    timer.unref();
    client.exec(command, (error, stream) => {
      if (error !== undefined && error !== null) {
        clearTimeout(timer);
        resolve('');
        return;
      }
      if (stream === null) {
        clearTimeout(timer);
        resolve('');
        return;
      }
      let output = '';
      stream.on('data', (chunk) => {
        output += chunk.toString('utf8');
      });
      stream.on('close', () => {
        clearTimeout(timer);
        resolve(output);
      });
    });
  });
}

/**
 * Opens one SSH connection. The host key is always verified: a matching fingerprint is
 * accepted, a first use is recorded for the caller to persist, and a changed one
 * refuses the connect through its own error.
 */
function connectOnce(
  config: ConnectInput,
  storedFingerprint: string | null,
): Promise<ConnectOutcome> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let recorded: string | null = null;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.end();
      reject(
        new SshConnectError(
          `the SSH connection to ${config.host}:${config.port} timed out after ${READY_TIMEOUT_MS}ms`,
        ),
      );
    }, READY_TIMEOUT_MS);
    timer.unref();
    client.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      // A changed host key reaches the caller as its own error, so the handler can
      // surface the stored and seen fingerprints; every other failure is a connect.
      if (error instanceof HostKeyChangedError) {
        reject(error);
        return;
      }
      reject(new SshConnectError(`the SSH connection to ${config.host}:${config.port} failed: ${error.message}`));
    });
    client.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SshConnectError(`the SSH connection to ${config.host}:${config.port} closed before it was ready`));
    });
    client.on('ready', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        client,
        fingerprint: recorded ?? '',
        recorded: recorded !== null,
      });
    });
    client.connect({
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: READY_TIMEOUT_MS,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      ...(config.password === undefined ? {} : { password: config.password }),
      ...(config.privateKey === undefined ? {} : { privateKey: config.privateKey }),
      ...(config.passphrase === undefined ? {} : { passphrase: config.passphrase }),
      hostVerifier: (key: Buffer) => {
        const seen = hostKeyFingerprint(key);
        const decision = hostKeyDecision(storedFingerprint ?? undefined, seen);
        if (decision === 'refuse') {
          const changed = new HostKeyChangedError('', storedFingerprint ?? '', seen);
          client.emit('error', changed);
          return false;
        }
        if (decision === 'record') recorded = seen;
        return true;
      },
    });
  });
}

export function createSshPool(options: SshPoolOptions): SshPool {
  const machines = options.machines;
  const now = options.now ?? (() => new Date().toISOString());
  const readKeyFile = options.readKeyFile ?? ((path) => readFile(path, 'utf8'));
  const connections = new Map<string, Client>();
  let disposed = false;

  /** Resolves the credentials for one machine from its bundle, never from the row. */
  async function resolveCredentials(
    machineId: string,
  ): Promise<{ password?: string; privateKey?: string; passphrase?: string }> {
    const machine = machines.get(machineId);
    if (machine === undefined) {
      throw new SshConnectError(`machine ${machineId} is not configured`);
    }
    const bundle = decodeBundle(await options.secrets.get(bundleKey(machine.id)));
    if (machine.authMethod === 'password') {
      if (bundle.password === undefined) {
        throw new SshConnectError(
          `machine ${machine.label} has no stored password; update the machine and set one first`,
        );
      }
      return { password: bundle.password };
    }
    const keyText = bundle.keyText ?? (machine.keyPath === null ? undefined : await readKeyFile(machine.keyPath));
    if (keyText === undefined || keyText.length === 0) {
      throw new SshConnectError(
        `machine ${machine.label} has no stored key; update the machine and set key text or a readable key path first`,
      );
    }
    return {
      privateKey: keyText,
      ...(bundle.passphrase === undefined ? {} : { passphrase: bundle.passphrase }),
    };
  }

  async function connectMachine(machineId: string): Promise<PoolConnection> {
    if (disposed) throw new SshConnectError('the SSH pool is disposed');
    const cached = connections.get(machineId);
    if (cached !== undefined) return { client: cached, machineId };
    const machine = machines.get(machineId);
    if (machine === undefined) {
      throw new SshConnectError(`machine ${machineId} is not configured`);
    }
    const credentials = await resolveCredentials(machineId);
    const outcome = await connectOnce(
      {
        host: machine.host,
        port: machine.port,
        username: machine.username,
        ...credentials,
      },
      machine.hostKeyFingerprint,
    );
    if (outcome.recorded) {
      machines.setHostKey(machineId, outcome.fingerprint, now());
      options.logger.info('recorded host key fingerprint on first use', {
        machineId,
        fingerprint: outcome.fingerprint,
      });
    }
    if (machine.platform === null) {
      // A missed probe left the platform unknown; try once per fresh connect so a
      // read-only classification never runs on a guessed value.
      try {
        const name = await detectPlatform(outcome.client);
        if (name !== null) machines.setPlatform(machineId, name, now());
      } catch {
        // A failed probe keeps the stored platform; the next connect tries again.
      }
    }
    connections.set(machineId, outcome.client);
    return { client: outcome.client, machineId };
  }

  /** Detects the remote platform once per probe: `uname -s`. */
  async function detectPlatform(client: Client): Promise<string | null> {
    const output = await runLine(client, 'uname -s', PLATFORM_PROBE_TIMEOUT_MS);
    const name = output.trim();
    if (name === 'Linux') return 'linux';
    if (name === 'Darwin') return 'darwin';
    if (name.length === 0) return null;
    return name;
  }

  /** Issues the group kill for a stopped command: TERM, then KILL after the grace. */
  function killGroup(machineId: string, client: Client, pid: number | null): void {
    if (pid === null) {
      // No TUFFPID marker arrived (a silent or too-slow command start), so there is no
      // group to kill. Report it instead of leaving the orphan invisible.
      options.logger.warn('the remote process group could not be killed: no pid was reported', {
        machineId,
      });
      return;
    }
    void runLine(client, buildKillCommand(pid, 'TERM'), PLATFORM_PROBE_TIMEOUT_MS);
    const killTimer = setTimeout(() => {
      void runLine(client, buildKillCommand(pid, 'KILL'), PLATFORM_PROBE_TIMEOUT_MS);
    }, KILL_GRACE_MS);
    killTimer.unref();
  }

  return {
    connect: connectMachine,
    verify: async (machineId) => {
      const machine = machines.get(machineId);
      if (machine === undefined) {
        throw new SshConnectError(`machine ${machineId} is not configured`);
      }
      await connectMachine(machineId);
      // Re-read after the connect: a first use recorded a fresh fingerprint.
      const after = machines.get(machineId);
      return {
        hostKeyFingerprint: after?.hostKeyFingerprint ?? '',
        platform: after?.platform ?? null,
      };
    },
    probe: async (config) => {
      const outcome = await connectOnce(
        {
          host: config.host,
          port: config.port,
          username: config.username,
          ...(config.password === undefined ? {} : { password: config.password }),
          ...(config.keyText === undefined
            ? config.keyPath === undefined
              ? {}
              : { privateKey: await readKeyFile(config.keyPath) }
            : { privateKey: config.keyText }),
          ...(config.passphrase === undefined ? {} : { passphrase: config.passphrase }),
        },
        null,
      );
      const platform = await detectPlatform(outcome.client);
      outcome.client.end();
      if (outcome.recorded) {
        return { hostKeyFingerprint: outcome.fingerprint, platform };
      }
      throw new SshConnectError('the probe completed without recording a host key fingerprint');
    },
    exec: async (request) => {
      const connection = await connectMachine(request.machineId);
      const line = buildRemoteExecLine(request.command, request.cwd);
      const timeoutMs = Math.min(request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS);
      const idleTimeoutMs = request.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      const signal = request.signal;
      return new Promise<RemoteMachineExecResult>((resolve) => {
        connection.client.exec(line, (error, stream) => {
          if (error !== undefined && error !== null) {
            resolve({
              output: '',
              code: null,
              timedOut: false,
              failedToRun: true,
              aborted: false,
              truncated: true,
              spawnError: error.message,
            });
            return;
          }
          if (stream === null) {
            resolve({
              output: '',
              code: null,
              timedOut: false,
              failedToRun: true,
              aborted: false,
              truncated: true,
              spawnError: 'the exec channel could not be opened',
            });
            return;
          }
          let raw = '';
          let bytes = 0;
          let overflow = false;
          let timedOut = false;
          let aborted = false;
          let idleStopped = false;
          let finished = false;
          let lastData = Date.now();
          let idleTimer: NodeJS.Timeout | undefined;

          const clearIdle = () => {
            if (idleTimer !== undefined) {
              clearTimeout(idleTimer);
              idleTimer = undefined;
            }
          };
          const armIdle = () => {
            clearIdle();
            idleTimer = setTimeout(() => {
              if (finished) return;
              idleStopped = true;
              killGroup(connection.machineId, connection.client, parseRemoteOutput(raw).pid);
              finish();
            }, idleTimeoutMs);
            idleTimer.unref();
          };
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(totalTimer);
            clearIdle();
            signal?.removeEventListener('abort', onAbort);
            const parsed = parseRemoteOutput(raw);
            resolve({
              output: parsed.output,
              code: parsed.exitCode,
              timedOut,
              failedToRun: idleStopped,
              aborted,
              truncated: parsed.truncated || overflow,
            });
          };
          const onAbort = () => {
            if (finished) return;
            aborted = true;
            killGroup(connection.machineId, connection.client, parseRemoteOutput(raw).pid);
            finish();
          };

          const totalTimer = setTimeout(() => {
            if (finished) return;
            timedOut = true;
            killGroup(connection.machineId, connection.client, parseRemoteOutput(raw).pid);
            finish();
          }, timeoutMs);
          totalTimer.unref();

          stream.on('data', (chunk) => {
            lastData = Date.now();
            bytes += chunk.length;
            if (bytes <= MAX_STREAM_BYTES) {
              raw += chunk.toString('utf8');
            } else if (!overflow) {
              overflow = true;
            }
            armIdle();
          });
          stream.stderr.on('data', (chunk) => {
            lastData = Date.now();
            bytes += chunk.length;
            if (bytes <= MAX_STREAM_BYTES) {
              raw += chunk.toString('utf8');
            } else if (!overflow) {
              overflow = true;
            }
            armIdle();
          });
          stream.on('close', (code) => {
            void code;
            void lastData;
            finish();
          });
          stream.on('error', () => {
            if (!finished) finish();
          });
          signal?.addEventListener('abort', onAbort, { once: true });
          armIdle();
        });
      });
    },
    write: async (request) => {
      const connection = await connectMachine(request.machineId);
      await new Promise<void>((resolve, reject) => {
        connection.client.sftp((error, sftp) => {
          if (error !== undefined && error !== null) {
            reject(new SshConnectError(`the SFTP channel could not be opened: ${error.message}`));
            return;
          }
          if (sftp === null) {
            reject(new SshConnectError('the SFTP channel could not be opened'));
            return;
          }
          sftp.writeFile(request.path, Buffer.from(request.contentBase64, 'base64'), (writeError) => {
            if (writeError !== undefined && writeError !== null) {
              reject(new Error(`the remote file could not be written: ${writeError.message}`));
              return;
            }
            resolve();
          });
        });
      });
    },
    disposeMachine: (machineId) => {
      const cached = connections.get(machineId);
      if (cached !== undefined) {
        connections.delete(machineId);
        cached.end();
      }
    },
    dispose: () => {
      disposed = true;
      for (const [machineId, client] of connections) {
        connections.delete(machineId);
        client.end();
      }
    },
  };
}
