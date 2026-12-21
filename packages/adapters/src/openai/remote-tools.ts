import type {
  RemoteMachinePort,
  RemoteTurnContext,
  TurnContext,
} from '@tuffcode/contracts';
import { applyEol, dominantEol, normalizeEol, type Eol } from '@tuffcode/shared';
import type { ToolName } from '@tuffcode/prompt';
import { posix } from 'node:path';
import {
  capOutput,
  decodeText,
  hashBytes,
  splitLines,
  type ToolExecutor,
} from './tools.js';
import type { AdapterDeps } from '@tuffcode/contracts';
import { posixJoin, posixRelative, posixResolveWithin } from '../remote/posix-path.js';
import { MAX_PDF_BYTES, pdfToReadText } from './read-pdf.js';

/**
 * The six harness tools over one SSH exec port. Every path belongs to the remote
 * machine, so only POSIX path helpers touch them, and the read-set keys are never
 * lowercased: POSIX is case sensitive. The markers mirror the local `runProcess` and
 * `bashTool` behaviour exactly.
 */

const MAX_READ_LINES = 2000;
const MAX_GLOB_ENTRIES = 200;
const MAX_GREP_RESULTS = 200;
const MAX_GREP_BYTES = 512 * 1024;
const DEFAULT_BASH_TIMEOUT = 120000;
const MAX_BASH_TIMEOUT = 600000;
const DEFAULT_BASH_IDLE_TIMEOUT = 60000;
const MIN_BASH_IDLE_TIMEOUT = 100;
const LF = String.fromCharCode(10);

const IGNORED_REMOTE_DIRS: readonly string[] = ['.git', 'node_modules', 'dist', 'out', 'coverage', '.tuffcode-ops'];

function ok(output: string): { output: string; isError: boolean } {
  return { output, isError: false };
}

function fail(output: string, retryable = false): { output: string; isError: boolean } {
  return { output, isError: true, ...(retryable ? { retryable: true } : {}) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(field + ' must be a non-empty string');
  }
  return value;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(number, min), max);
}

function formatDuration(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

interface RemoteHarness {
  machineId: string;
  port: RemoteMachinePort;
  label(target: string): string;
}

function remoteHarness(ctx: TurnContext, deps: AdapterDeps): RemoteHarness {
  const remote: RemoteTurnContext | undefined = ctx.remote;
  const port = deps.remoteExec;
  if (remote === undefined || port === undefined) {
    throw new Error('this turn has no remote machine; the tool cannot run remotely');
  }
  return {
    machineId: remote.machineId,
    port: port,
    label: (target) => posixRelative(ctx.cwd, target),
  };
}

function remoteKey(target: string): string {
  // POSIX is case sensitive: a remote read-set key is never lowercased.
  return target;
}

/** Single-quotes one path fragment for the remote POSIX shell. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The remote line that reads one file as base64, or lists a directory. */
export function remoteReadLine(path: string): string {
  const q = shQuote(path);
  return `if [ -d ${q} ]; then printf 'TUFFDIR\\n'; ls -1A ${q}; else base64 ${q}; fi`;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

/** One remote read outcome: the raw bytes, or the directory listing lines. */
type RemoteRead =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'directory'; entries: string[] }
  | { kind: 'missing'; message: string };

async function remoteRead(
  harness: RemoteHarness,
  target: string,
  signal?: AbortSignal,
): Promise<RemoteRead> {
  const outcome = await harness.port.exec({
    machineId: harness.machineId,
    command: remoteReadLine(target),
    timeoutMs: 30000,
    ...(signal === undefined ? {} : { signal }),
  });
  if (outcome.spawnError !== undefined) {
    return { kind: 'missing', message: `failed to run the remote read: ${outcome.spawnError}` };
  }
  if (outcome.timedOut) return { kind: 'missing', message: 'the remote read timed out' };
  if (outcome.aborted) return { kind: 'missing', message: 'the remote read was aborted' };
  const output = outcome.code === 0 ? outcome.output : '';
  if (output.startsWith('TUFFDIR\n')) {
    const entries = output
      .slice('TUFFDIR\n'.length)
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    return { kind: 'directory', entries };
  }
  const body = output.replace(/\s+/g, '');
  if (body.length === 0) {
    if (outcome.code === 0) return { kind: 'file', bytes: Buffer.alloc(0) };
    return { kind: 'missing', message: `the remote read failed with code ${String(outcome.code)}` };
  }
  return { kind: 'file', bytes: Buffer.from(body, 'base64') };
}

const remoteReadTool: ToolExecutor = async (args, ctx, state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const target = posixResolveWithin(ctx.cwd, requireString(args.path, 'path'));
    const label = harness.label(target);
    const read = await remoteRead(harness, target, ctx.signal);
    if (read.kind === 'missing') return fail(read.message);
    if (read.kind === 'directory') {
      const body = read.entries.length === 0 ? '(empty directory)' : read.entries.join(LF);
      return ok(capOutput(`${label} is a directory (${read.entries.length} entries):${LF}${body}`));
    }
    let text = decodeText(read.bytes);
    // The shared read description advertises PDF text, so the remote executor keeps
    // the same branch: the bytes are already in hand, only the parser differs.
    if (text === null && /\.pdf$/i.test(target)) {
      if (read.bytes.length > MAX_PDF_BYTES) {
        const megabytes = Math.ceil(read.bytes.length / (1024 * 1024));
        return fail(`cannot read ${label}: PDF too large (${megabytes} MB)`);
      }
      text = await pdfToReadText(read.bytes);
    }
    if (text === null) return fail(`cannot read ${label}: binary or non-UTF-8 file`);
    state.readSet.set(remoteKey(target), hashBytes(read.bytes));
    const lines = splitLines(text);
    if (lines.length === 0) return ok('(empty file)');
    const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = clampInt(args.limit, MAX_READ_LINES, 1, MAX_READ_LINES);
    if (offset > lines.length) {
      return ok(`[no lines at offset ${offset}; file has ${lines.length} lines]`);
    }
    const start = offset - 1;
    const end = Math.min(start + limit, lines.length);
    const body: string[] = [];
    for (let index = start; index < end; index += 1) {
      body.push(`${index + 1}: ${lines[index] ?? ''}`);
    }
    let output = body.join(LF);
    if (end < lines.length) {
      output += `${LF}[showing lines ${offset}-${end} of ${lines.length}]`;
    }
    return ok(capOutput(output));
  } catch (error) {
    return fail(errorMessage(error));
  }
};

const remoteEditTool: ToolExecutor = async (args, ctx, state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const target = posixResolveWithin(ctx.cwd, requireString(args.path, 'path'));
    const label = harness.label(target);
    const key = remoteKey(target);
    const expected = state.readSet.get(key);
    if (expected === undefined) return fail(`read the file first: ${label}`);
    const read = await remoteRead(harness, target, ctx.signal);
    if (read.kind === 'missing') return fail(read.message);
    if (read.kind === 'directory') return fail(`cannot edit ${label}: path is a directory`);
    if (hashBytes(read.bytes) !== expected) {
      return fail(`file changed since read; read it again: ${label}`);
    }
    const text = decodeText(read.bytes);
    if (text === null) return fail(`cannot edit ${label}: binary or non-UTF-8 file`);
    const oldString = typeof args.old_string === 'string' ? args.old_string : '';
    const newString = typeof args.new_string === 'string' ? args.new_string : '';
    if (oldString.length === 0) return fail('old_string must not be empty');
    const eol: Eol = dominantEol(text);
    const lfText = normalizeEol(text, 'lf');
    const oldLf = normalizeEol(oldString, 'lf');
    const newLf = normalizeEol(newString, 'lf');
    const occurrences = countOccurrences(lfText, oldLf);
    if (occurrences === 0) {
      return fail(`old_string not found in ${label}; read the file and retry with exact text`);
    }
    const replaceAll = args.replace_all === true;
    if (occurrences > 1 && !replaceAll) {
      return fail(
        `old_string matches ${occurrences} times in ${label}; add surrounding context to disambiguate`,
      );
    }
    const replaced = replaceAll ? occurrences : 1;
    let next: string;
    if (replaceAll) {
      next = lfText.split(oldLf).join(newLf);
    } else {
      const found = lfText.indexOf(oldLf);
      next = lfText.slice(0, found) + newLf + lfText.slice(found + oldLf.length);
    }
    const outText = applyEol(next, eol);
    await harness.port.write({
      machineId: harness.machineId,
      path: target,
      contentBase64: Buffer.from(outText, 'utf8').toString('base64'),
    });
    state.readSet.set(key, hashBytes(Buffer.from(outText, 'utf8')));
    return ok(`edited ${label}: replaced ${replaced} occurrence(s)`);
  } catch (error) {
    return fail(errorMessage(error));
  }
};

const remoteWriteTool: ToolExecutor = async (args, ctx, state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const target = posixResolveWithin(ctx.cwd, requireString(args.path, 'path'));
    const label = harness.label(target);
    const content = typeof args.content === 'string' ? args.content : null;
    if (content === null) return fail('content must be a string');
    let eol: Eol = 'lf';
    const read = await remoteRead(harness, target, ctx.signal);
    if (read.kind === 'directory') return fail(`cannot write ${label}: path is a directory`);
    if (read.kind === 'file') {
      const existing = decodeText(read.bytes);
      if (existing !== null) eol = dominantEol(existing);
    }
    // A command-line base64 write hits ARG_MAX on real files, so content goes over SFTP.
    const directory = posix.dirname(target);
    const mkResult = await harness.port.exec({
      machineId: harness.machineId,
      command: `mkdir -p ${shQuote(directory)}`,
      timeoutMs: 30000,
      signal: ctx.signal,
    });
    if (mkResult.code !== 0) {
      return fail(`the remote directory could not be created: ${directory}`);
    }
    const outText = applyEol(content, eol);
    const outBytes = Buffer.from(outText, 'utf8');
    await harness.port.write({
      machineId: harness.machineId,
      path: target,
      contentBase64: outBytes.toString('base64'),
    });
    state.readSet.set(remoteKey(target), hashBytes(outBytes));
    return ok(`wrote ${label} (${outBytes.byteLength} bytes)`);
  } catch (error) {
    return fail(errorMessage(error));
  }
};

/** The remote `find` line: files only, with one `-not -path` clause per ignored tree. */
export function remoteFindLine(base: string): string {
  const clauses = IGNORED_REMOTE_DIRS.map(
    (dir) => `-not -path ${shQuote(`*/${dir}/*`)} -not -path ${shQuote(`*/${dir}`)}`,
  ).join(' ');
  return `find ${shQuote(base)} -type f ${clauses}`;
}

const remoteGlobTool: ToolExecutor = async (args, ctx, _state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const pattern = requireString(args.pattern, 'pattern');
    const base =
      args.path === undefined ? ctx.cwd : posixResolveWithin(ctx.cwd, requireString(args.path, 'path'));
    const outcome = await harness.port.exec({
      machineId: harness.machineId,
      command: remoteFindLine(base),
      timeoutMs: 30000,
      signal: ctx.signal,
    });
    if (outcome.spawnError !== undefined) {
      return fail(`failed to run the remote find: ${outcome.spawnError}`);
    }
    if (outcome.timedOut) return fail('the remote find timed out');
    if (outcome.aborted) return fail('the remote find was aborted');
    const matches: string[] = [];
    const all = outcome.output.split(/\r?\n/).filter((line) => line.length > 0);
    for (const entry of all) {
      // The pattern is matched against the path relative to the base, like the local glob.
      const rel = posixRelative(base, entry);
      if (!safeMatchesGlob(rel, pattern)) continue;
      matches.push(rel);
      if (matches.length >= MAX_GLOB_ENTRIES) break;
    }
    if (matches.length === 0) return ok(`no files matched ${pattern}`);
    return ok(capOutput(matches.join(LF)));
  } catch (error) {
    return fail(errorMessage(error));
  }
};

/** `path.posix.matchesGlob` refuses an invalid pattern; that refusal is a tool failure. */
function safeMatchesGlob(path: string, pattern: string): boolean {
  try {
    return posix.matchesGlob(path, pattern);
  } catch {
    return false;
  }
}

/** The remote `grep` flag head, kept pure so tests can assert it. */
export function remoteGrepFlags(request: {
  mode: 'content' | 'files' | 'count';
  caseSensitive: boolean;
  glob: string | null;
}): string[] {
  const flags = ['-rnI', '--exclude-dir=.git'];
  for (const dir of IGNORED_REMOTE_DIRS) {
    if (dir === '.git') continue;
    flags.push(`--exclude-dir=${dir}`);
  }
  if (!request.caseSensitive) flags.push('-i');
  if (request.glob !== null) flags.push(shQuote(`--include=${request.glob}`));
  if (request.mode === 'files') flags.push('-l');
  if (request.mode === 'count') flags.push('-c');
  return flags;
}

/** One grep output line as the remote base reports it, rewritten to the shared shape. */
function remoteGrepRow(line: string, base: string, root: string): string | null {
  const match = /^(.*?):(\d+):(.*)$/.exec(line);
  if (match === null) return null;
  const file = match[1] ?? '';
  const absolute = file.startsWith('/') ? file : posixJoin(base, file);
  return `${posixRelative(root, absolute)}:${match[2] ?? '0'}: ${match[3] ?? ''}`;
}

const remoteGrepTool: ToolExecutor = async (args, ctx, _state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const pattern = requireString(args.pattern, 'pattern');
    const caseSensitive = args.case_sensitive !== false;
    const mode: 'content' | 'files' | 'count' =
      args.mode === 'files' || args.mode === 'count' ? args.mode : 'content';
    const maxResults = clampInt(args.max_results, MAX_GREP_RESULTS, 1, MAX_GREP_RESULTS);
    const target =
      args.path === undefined ? ctx.cwd : posixResolveWithin(ctx.cwd, requireString(args.path, 'path'));
    const glob = typeof args.glob === 'string' && args.glob.length > 0 ? args.glob : null;
    const flags = remoteGrepFlags({ mode, caseSensitive, glob });
    const command = `grep ${flags.join(' ')} -- ${shQuote(pattern)} ${shQuote(target)}`;
    const outcome = await harness.port.exec({
      machineId: harness.machineId,
      command: command,
      timeoutMs: 20000,
      signal: ctx.signal,
    });
    if (outcome.spawnError !== undefined) {
      return fail(`failed to run the remote grep: ${outcome.spawnError}`);
    }
    if (outcome.timedOut) return fail('grep timed out after 20000ms');
    if (outcome.aborted) return fail('grep aborted');
    const lines = outcome.output.split(/\r?\n/).filter((line) => line.length > 0);
    // grep exits 1 for "no matches" and 2 for a bad pattern or a missing path.
    if (outcome.code !== 0 && outcome.code !== 1) {
      const message = lines.find((line) => line.trim().length > 0) ?? `grep exited with code ${String(outcome.code)}`;
      return fail(message.slice(0, MAX_GREP_BYTES));
    }
    if (mode !== 'content') {
      const rows: string[] = [];
      for (const line of lines) {
        // files mode reports one path per line; count mode reports `path:count`.
        const match = mode === 'count' ? /^(.*):(\d+)$/.exec(line) : null;
        const file = mode === 'files' ? line : (match?.[1] ?? '');
        const count = match?.[2];
        if (file.length === 0) continue;
        const absolute = file.startsWith('/') ? file : posixJoin(target, file);
        const label = posixRelative(ctx.cwd, absolute);
        rows.push(mode === 'files' ? label : `${label}:${count ?? '0'}`);
        if (rows.length >= maxResults) break;
      }
      if (rows.length === 0) return ok(`no matches for ${pattern}`);
      return ok(capOutput(rows.join(LF)));
    }
    const rows: string[] = [];
    for (const line of lines) {
      const row = remoteGrepRow(line, target, ctx.cwd);
      if (row === null) continue;
      rows.push(row);
      if (rows.length >= maxResults) break;
    }
    if (rows.length === 0) return ok(`no matches for ${pattern}`);
    return ok(capOutput(rows.join(LF)));
  } catch (error) {
    return fail(errorMessage(error));
  }
};

const remoteBashTool: ToolExecutor = async (args, ctx, _state, deps) => {
  try {
    const harness = remoteHarness(ctx, deps);
    const command = requireString(args.command, 'command');
    const timeoutMs = clampInt(args.timeout_ms, DEFAULT_BASH_TIMEOUT, 1000, MAX_BASH_TIMEOUT);
    // The idle window can never outlive the hard timeout, exactly like the local bash.
    const idleTimeoutMs = clampInt(
      args.idle_timeout_ms,
      DEFAULT_BASH_IDLE_TIMEOUT,
      MIN_BASH_IDLE_TIMEOUT,
      timeoutMs,
    );
    const cwd =
      args.cwd === undefined ? ctx.cwd : posixResolveWithin(ctx.cwd, requireString(args.cwd, 'cwd'));
    const outcome = await harness.port.exec({
      machineId: harness.machineId,
      command: command,
      cwd: cwd,
      timeoutMs: timeoutMs,
      idleTimeoutMs: idleTimeoutMs,
      signal: ctx.signal,
    });
    let output =
      outcome.spawnError !== undefined
        ? `failed to start shell: ${outcome.spawnError}`
        : outcome.output;
    if (outcome.truncated === true) output += `${LF}[output truncated]`;
    if (outcome.failedToRun) {
      output += `${LF}[no output for ${formatDuration(idleTimeoutMs)}; the command was stopped before finishing]`;
      output += `${LF}Do not claim this command passed; it did not finish.`;
    }
    if (outcome.timedOut) output += `${LF}[timed out after ${timeoutMs}ms]`;
    if (outcome.aborted) output += `${LF}[aborted]`;
    if (output.length === 0) output = '(no output)';
    const isError =
      outcome.timedOut || outcome.failedToRun || outcome.aborted || outcome.spawnError !== undefined || outcome.code !== 0;
    return { output, isError };
  } catch (error) {
    return fail(errorMessage(error));
  }
};

export const REMOTE_EXECUTORS: Record<ToolName, ToolExecutor> = {
  bash: remoteBashTool,
  read: remoteReadTool,
  edit: remoteEditTool,
  write: remoteWriteTool,
  glob: remoteGlobTool,
  grep: remoteGrepTool,
};
