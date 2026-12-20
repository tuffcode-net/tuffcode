import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { newId, normalizePath, toLongPath, type Logger } from '@tuffcode/shared';
import type { IPty, spawn } from 'node-pty';
import type { Repos } from '../db/repos/index.js';
import type { WarningLog } from '../diagnostics.js';
import { conflict, notFound, RpcError } from '../errors.js';
import { scrubbedEnv } from '../git/runGit.js';
import { requireLocalThread } from '../remote-thread.js';
import { resolveShell, shellFamily, type ShellExists } from './shell.js';

type PtySpawn = typeof spawn;

export type PtyLoader = () => PtySpawn;

/** Keeps a failed load and its reason so later opens fail the same way without retrying. */
type PtyBackend = { spawn: PtySpawn } | { failure: string };

function loadPtyModule(): PtySpawn {
  // The server bundle is ESM with node-pty kept external, so `require` comes from this
  // module's URL and resolves the same node_modules a static import would have used.
  const require = createRequire(import.meta.url);
  const backend: { spawn: PtySpawn } = require('node-pty');
  return backend.spawn;
}

/** One chunk of pty output, tagged so the caller can broadcast `terminal.data`. */
export interface TerminalDataEvent {
  terminalId: string;
  threadId: string;
  data: string;
}

export type TerminalDataSink = (event: TerminalDataEvent) => void;

export interface TerminalSessionInfo {
  terminalId: string;
  threadId: string;
  cwd: string;
  shell: string;
}

export interface TerminalServiceOptions {
  repos: Repos;
  onData: TerminalDataSink;
  shellExists?: ShellExists;
  /** Injected by tests to simulate a native backend that cannot load. */
  loadPty?: PtyLoader;
  /** Receives the one-time degradation warning; the server routes it to `server.warning`. */
  onWarning?: (message: string) => void;
  /** Test seam: replaces node-pty's `spawn` and skips the lazy backend load. */
  spawnPty?: typeof spawn;
  logger: Logger;
  /** The diagnostics warning log; a close that cannot confirm the exit lands here. */
  warnings: WarningLog;
}

interface Session extends TerminalSessionInfo {
  pty: IPty;
  exited: Promise<void>;
  closing: boolean;
  producedOutput: boolean;
}

const KILL_TIMEOUT_MS = 2_000;
/** How long a POSIX shell gets to act on SIGHUP before its session is killed. */
const HANGUP_GRACE_MS = 500;
const SHELL_EXIT_NOTICE = '\r\n[tuffcode] shell exited before producing output\r\n';

/**
 * Environment for a pty: the server's own environment with every spelling of the
 * bearer token removed and `TERM` pinned to what the renderer's xterm expects.
 */
export function terminalEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(scrubbedEnv(source))) {
    if (value === undefined) continue;
    // Windows environment keys are case-insensitive, so drop every spelling.
    if (key.toUpperCase() === 'TUFFCODE_TOKEN') continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  return env;
}

function worktreeCwd(worktreePath: string): string | null {
  const cwd = toLongPath(normalizePath(worktreePath));
  try {
    return statSync(cwd).isDirectory() ? cwd : null;
  } catch {
    return null;
  }
}

/**
 * The directory the shell starts in. A worktree thread must have its own checkout on
 * disk. A folder thread stores the project checkout itself as its worktree path, so a
 * stored path that is temporarily unavailable falls back to the project's current
 * path; a worktree thread never silently drops into the project checkout.
 */
function terminalCwd(repos: Repos, threadId: string): string {
  const thread = repos.threads.get(threadId);
  if (thread === undefined) throw notFound('thread not found');
  if (thread.worktreePath === null) throw conflict('thread has no worktree');
  // A remote thread has no local checkout to open a shell in; the agent's bash tool
  // runs on the machine itself.
  requireLocalThread(repos, thread);
  const stored = worktreeCwd(thread.worktreePath);
  if (stored !== null) return stored;
  if (thread.branch === null) {
    const project = repos.projects.get(thread.projectId);
    const projectPath = project === undefined ? null : worktreeCwd(project.path);
    if (projectPath !== null) return projectPath;
  }
  throw conflict('thread worktree is not a directory');
}

function runTaskkill(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    execFile(
      'taskkill',
      ['/T', '/F', '/PID', String(pid)],
      { windowsHide: true, timeout: KILL_TIMEOUT_MS },
      () => {
        resolve();
      },
    );
  });
}

/**
 * Resolves true when the pty reports its exit, or false once `timeoutMs` passes
 * without one, so shutdown stays bounded when a child refuses to die.
 */
function waitForExit(session: Session, timeoutMs = KILL_TIMEOUT_MS): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), timeoutMs);
  timer.unref();
  void session.exited.then(() => {
    clearTimeout(timer);
    resolve(true);
  });
  return promise;
}

/**
 * Pids in a `ps -A -o pid=,sess=` listing whose session id is `sid`, or null when
 * the listing does not prove it carries session ids. Darwin's `sess` is a session
 * pointer printed as bare hex (`%lx`), not an id, and some `ps` formats print 0;
 * a hex pointer can be all decimal digits, so "some row parses as a number" is not
 * proof. Only a row whose value is the shell's session id proves the column, and a
 * pointer never equals a pid. An absent session cannot be told apart from an
 * unusable column here, so it also answers null and the caller falls back to the
 * shell's process group. The Linux `/proc` scan can tell those apart and still
 * returns an empty array for an empty session.
 */
export function parseSessionListing(stdout: string, sid: number): number[] | null {
  const pids: number[] = [];
  for (const line of stdout.split('\n')) {
    const [pidText, sessionText] = line.trim().split(/\s+/);
    if (!/^\d+$/.test(pidText ?? '') || !/^\d+$/.test(sessionText ?? '')) continue;
    const pid = Number(pidText);
    // pid 0 would signal this process group, so only real pids are collected.
    if (pid <= 0 || Number(sessionText) !== sid) continue;
    pids.push(pid);
  }
  return pids.length > 0 ? pids : null;
}

/**
 * Pids in the session led by `sid`, or null when the session cannot be listed, or
 * when a `ps` listing does not prove it carries session ids. `forkpty` calls
 * `setsid`, so the shell is a session leader and every job it starts shares the
 * session id, including jobs an interactive shell puts in their own process group.
 * Reads `/proc` on Linux; elsewhere asks `ps` for the same id.
 */
async function sessionPids(sid: number): Promise<number[] | null> {
  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      return null;
    }
    const pids: number[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[3] === String(sid)) pids.push(Number(entry));
      } catch {
        // The process exited between the listing and the read.
      }
    }
    return pids;
  }
  const { promise, resolve } = Promise.withResolvers<number[] | null>();
  execFile('ps', ['-A', '-o', 'pid=,sess='], { timeout: KILL_TIMEOUT_MS }, (error, stdout) => {
    resolve(error !== null ? null : parseSessionListing(stdout, sid));
  });
  return promise;
}

/**
 * Force-kills the shell and every process in its pty session. Neither the shell
 * pid nor its process group is the whole tree: an interactive shell gives each
 * job its own group, and a shell that exits does not always hang up its jobs.
 * A job can also fork between the scan and the signal, so the sweep runs twice
 * and the second scan sees that child. When the session cannot be listed, the
 * shell's process group is signalled instead, which still takes the shell and
 * its foreground pipeline down.
 */
async function killSessionTree(sid: number): Promise<void> {
  let listed = false;
  for (let pass = 0; pass < 2; pass += 1) {
    const pids = await sessionPids(sid);
    if (pids === null) break;
    listed = true;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  if (!listed) {
    try {
      process.kill(-sid, 'SIGKILL');
    } catch {
      // No process group left to signal.
    }
  }
}

/**
 * Closes a pty and ends its process tree. Windows sweeps the tree with
 * `taskkill /T /F` while the shell pid still exists, then closes the pty:
 * killing the pty first would destroy the tree root before taskkill could find
 * it. On POSIX the shell gets a moment to hang up its jobs on SIGHUP, then the
 * pty's whole session is killed and the shell's exit is awaited. SIGHUP alone is
 * not enough: a shell can swallow the first hangup or exit without forwarding it,
 * and either way its jobs would outlive the tab.
 */
async function killSession(session: Session): Promise<boolean> {
  session.closing = true;
  const pid = session.pty.pid;
  if (process.platform === 'win32') {
    if (pid > 0) await runTaskkill(pid);
    try {
      session.pty.kill();
    } catch {
      // Already exited.
    }
  } else if (pid > 0) {
    try {
      process.kill(pid, 'SIGHUP');
    } catch {
      // Already exited.
    }
    await waitForExit(session, HANGUP_GRACE_MS);
    await killSessionTree(pid);
  } else {
    try {
      session.pty.kill();
    } catch {
      // Already exited.
    }
  }
  return waitForExit(session);
}

/**
 * Records a close that could not confirm the exit. Teardown never throws, so a
 * surviving child is reported to the log and the diagnostics warning log instead:
 * the pid and the pty's session id are what a bug report needs. This deliberately
 * does not emit `server.warning`: that event type is on the remote allowlist, and a
 * paired phone has no use for the desktop's process layout.
 */
function reportCloseTimeout(session: Session, logger: Logger, warnings: WarningLog): void {
  const pid = session.pty.pid;
  // forkpty makes the shell a session leader, so its session id is its pid; Windows
  // has no POSIX session, and a pty without a pid has neither.
  const sessionId = process.platform === 'win32' || pid <= 0 ? null : pid;
  logger.warn('terminal close did not observe the exit', {
    terminalId: session.terminalId,
    threadId: session.threadId,
    pid,
    sessionId,
  });
  warnings.push(
    sessionId === null
      ? `terminal ${session.terminalId} did not exit after close (pid ${pid})`
      : `terminal ${session.terminalId} did not exit after close (pid ${pid}, session ${sessionId})`,
  );
}

/**
 * Owns every live pty, one per terminal tab. Output is forwarded chunk by chunk to
 * `onData` and never buffered here: the renderer's xterm is the only scrollback.
 */
export class TerminalService {
  readonly #repos: Repos;
  readonly #onData: TerminalDataSink;
  readonly #shellExists: ShellExists | undefined;
  readonly #loadPty: PtyLoader;
  readonly #onWarning: (message: string) => void;
  readonly #spawnPty: typeof spawn | undefined;
  readonly #logger: Logger;
  readonly #warnings: WarningLog;
  readonly #sessions = new Map<string, Session>();
  #ptyBackend: PtyBackend | undefined;

  constructor(options: TerminalServiceOptions) {
    this.#repos = options.repos;
    this.#onData = options.onData;
    this.#shellExists = options.shellExists;
    this.#loadPty = options.loadPty ?? loadPtyModule;
    this.#onWarning = options.onWarning ?? (() => undefined);
    this.#spawnPty = options.spawnPty;
    this.#logger = options.logger;
    this.#warnings = options.warnings;
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** Session metadata, or undefined once the pty has exited or been closed. */
  get(terminalId: string): TerminalSessionInfo | undefined {
    const session = this.#sessions.get(terminalId);
    if (session === undefined) return undefined;
    return {
      terminalId: session.terminalId,
      threadId: session.threadId,
      cwd: session.cwd,
      shell: session.shell,
    };
  }

  /**
   * The native backend, loaded on first use. A load failure is kept so every later
   * open fails the same way, and the warning is pushed once instead of per tab.
   */
  #backend(): PtySpawn {
    const backend = (this.#ptyBackend ??= this.#loadBackend());
    if ('failure' in backend) {
      throw new RpcError('internal', `pty backend unavailable: ${backend.failure}`);
    }
    return backend.spawn;
  }

  #loadBackend(): PtyBackend {
    try {
      return { spawn: this.#loadPty() };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#onWarning(`pty backend unavailable: ${reason}`);
      return { failure: reason };
    }
  }

  /** Spawns a shell in the thread's checkout (or the project folder for folder threads). */
  open(
    threadId: string,
    cols: number,
    rows: number,
  ): { terminalId: string; shellFamily: 'posix' | 'powershell' | 'cmd' } {
    const cwd = terminalCwd(this.#repos, threadId);
    const shell = resolveShell(this.#repos.settings.get().shell, this.#shellExists);
    const spawnShell = this.#spawnPty ?? this.#backend();
    const terminalId = newId('term');
    const pty = spawnShell(shell, [], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: terminalEnv(),
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
    });
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const session: Session = {
      terminalId,
      threadId,
      cwd,
      shell,
      pty,
      exited,
      closing: false,
      producedOutput: false,
    };
    this.#sessions.set(terminalId, session);
    pty.onData((data) => {
      session.producedOutput = true;
      this.#onData({ terminalId, threadId, data });
    });
    pty.onExit(() => {
      // A spawn failure surfaces only here; tell the renderer instead of leaving a
      // blank tab with no diagnostic.
      if (!session.producedOutput && !session.closing) {
        this.#onData({ terminalId, threadId, data: SHELL_EXIT_NOTICE });
      }
      resolveExit();
      this.#sessions.delete(terminalId);
    });
    return { terminalId, shellFamily: shellFamily(shell) };
  }

  input(terminalId: string, data: string): void {
    this.#session(terminalId).pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.#session(terminalId).pty.resize(cols, rows);
  }

  /**
   * Forgets the session, then kills the pty and its process tree. Returns whether
   * the exit was observed; a close that could not confirm it still completes and is
   * reported instead of thrown.
   */
  async close(terminalId: string): Promise<boolean> {
    const session = this.#session(terminalId);
    this.#sessions.delete(terminalId);
    const exited = await killSession(session);
    if (!exited) reportCloseTimeout(session, this.#logger, this.#warnings);
    return exited;
  }

  /** Kills every session; the server calls this on shutdown. */
  async disposeAll(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(
      sessions.map(async (session) => {
        if (!(await killSession(session))) {
          reportCloseTimeout(session, this.#logger, this.#warnings);
        }
      }),
    );
  }

  #session(terminalId: string): Session {
    const session = this.#sessions.get(terminalId);
    if (session === undefined) throw notFound('terminal not found');
    return session;
  }
}
