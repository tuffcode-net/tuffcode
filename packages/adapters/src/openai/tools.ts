import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { glob as fsGlob, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { browserRefRegistry } from '@tuffcode/contracts';
import type {
  AdapterDeps,
  ExtraToolName,
  ExtraToolRunner,
  PermissionMode,
  ToolResultImage,
  TurnContext,
  TurnToolOptions,
} from '@tuffcode/contracts';
import {
  SUBAGENT_TOOL_NAME,
  TOOL_NAMES,
  isSubagentAction,
  isSubagentDepth,
  isSubagentType,
  type ToolName,
} from '@tuffcode/prompt';
import {
  applyEol,
  dominantEol,
  killProcessTree,
  normalizeEol,
  processTreeSpawnOptions,
  resolveWithin,
  type Eol,
} from '@tuffcode/shared';
import { isExtraToolName } from '../extra-tools.js';
import { scanShellCommand, shellFamiliesFor, type ShellFamily } from './readonly-shell.js';
import { REMOTE_EXECUTORS } from './remote-tools.js';
import { MAX_PDF_BYTES, pdfToReadText } from './read-pdf.js';

const MAX_OUTPUT = 64 * 1024;
const MAX_READ_LINES = 2000;
const DEFAULT_BASH_TIMEOUT = 120000;
const MAX_BASH_TIMEOUT = 600000;
const DEFAULT_BASH_IDLE_TIMEOUT = 60000;
const MIN_BASH_IDLE_TIMEOUT = 100;
const MAX_GLOB_ENTRIES = 200;
const MAX_DIR_ENTRIES = 200;
const MAX_GREP_RESULTS = 200;
const LF = String.fromCharCode(10);
const IGNORED_DIRS: Record<string, true> = {
  '.git': true,
  node_modules: true,
  dist: true,
  out: true,
  coverage: true,
  '.tuffcode-ops': true,
};

export interface ToolSessionState {
  readSet: Map<string, string>;
}

export interface ToolExecResult {
  output: string;
  isError: boolean;
  /**
   * Images the tool produced, in memory only. The harness adapters inline them when the
   * turn has vision and otherwise name them in a text note. Never persisted or logged.
   */
  images?: ToolResultImage[];
  /**
   * Set only for a transient failure the harness may retry: a spawn, a timeout, a
   * dropped transport. A validation error the model can fix, a permission denial, and
   * a destructive action that may have partly applied stay false.
   */
  retryable?: boolean;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: TurnContext,
  state: ToolSessionState,
  deps: AdapterDeps,
) => Promise<ToolExecResult>;

export type PermissionDecision = 'allow' | 'approve' | 'deny';

export function createToolSessionState(): ToolSessionState {
  return { readSet: new Map() };
}

function ok(output: string): ToolExecResult {
  return { output, isError: false };
}

function fail(output: string, retryable = false): ToolExecResult {
  return { output, isError: true, ...(retryable ? { retryable: true } : {}) };
}

/**
 * Appends the harness diagnostics block to a successful write. A port that returns
 * null or throws leaves the result untouched: diagnostics are a bonus, never a
 * failure of the write that already succeeded.
 */
async function withDiagnostics(
  output: string,
  target: string,
  text: string,
  ctx: TurnContext,
  deps: AdapterDeps,
): Promise<string> {
  const port = deps.diagnostics;
  if (port === undefined) return output;
  let block: string | null;
  try {
    block = await port({ cwd: ctx.cwd, path: target, text });
  } catch {
    return output;
  }
  return block === null ? output : output + LF + LF + block;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The codes a server port raises for a refusal or a validation failure (the shared
 * `RpcErrorCode` set). Those are the model's or the user's to resolve, so a retry cannot
 * change the answer. Any other thrown value is an execution failure a retry may clear.
 */
const PORT_REFUSAL_CODES: Readonly<Record<string, true>> = {
  unauthorized: true,
  'bad-request': true,
  'not-found': true,
  conflict: true,
  'permission-denied': true,
  internal: true,
};

function isPortRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && PORT_REFUSAL_CODES[code] === true;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(field + ' must be a non-empty string');
  }
  return value;
}

function formatDuration(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(number, min), max);
}

function resolvePath(ctx: TurnContext, value: unknown, field: string): string {
  return resolveWithin(ctx.cwd, requireString(value, field));
}

function displayPath(root: string, target: string): string {
  const rel = relative(root, target);
  return rel.length === 0 ? '.' : rel.split('\\').join('/');
}

function readKey(target: string): string {
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

/** The byte hash one harness tool shares with another through the session read-set. */
export function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function isIgnoredPath(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => IGNORED_DIRS[segment] === true);
}

export function capOutput(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_OUTPUT) return text;
  const note = LF + '[output truncated]';
  const budget = MAX_OUTPUT - Buffer.byteLength(note, 'utf8');
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low) + note;
}

const DESTRUCTIVE_COMMANDS: readonly RegExp[] = [
  /\brm\s+-[a-z]*[rf][a-z]*\s+(\/|~|\$HOME|\*)(\s|$)/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bgit\s+push\b[^\n]*--force/i,
  /\bshutdown\b/i,
];

/**
 * Whether a command matches the destructive list: a whole-drive or home removal, a
 * format, diskpart, a forced push, or a shutdown. A worker profile refuses these
 * outright, because no approval arrives to answer them.
 */
export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_COMMANDS.some((pattern) => pattern.test(command));
}

/** `@e1`, `e1`, `1` and the number 1 all name the same snapshot ref. */
function browserRefNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 ? value : 0;
  if (typeof value !== 'string') return 0;
  const match = /^@?e?(\d+)$/i.exec(value.trim());
  if (match === null || match[1] === undefined) return 0;
  return Number(match[1]);
}

/** Known actions per extra tool; anything else is refused rather than guessed at. */
const EXTRA_TOOL_ACTIONS: Record<ExtraToolName, readonly string[]> = {
  mcp: ['list', 'call'],
  memory: ['search', 'add'],
  config: ['list', 'provider.add', 'provider.model.add', 'mcp.add', 'settings.set'],
  todo: ['init', 'start', 'done', 'drop', 'rm', 'append', 'view'],
  skill: [],
  web_fetch: [],
  diagnostics: [],
  web_search: [],
  browser: [
    'snapshot',
    'console',
    'requests',
    'url',
    'screenshot',
    'navigate',
    'wait',
    'click',
    'doubleClick',
    'rightClick',
    'hover',
    'type',
    'select',
    'scroll',
    'press',
  ],
};

/** Tools without an `action` argument; their key argument names what they do. */
const ACTIONLESS_EXTRA_TOOLS: Partial<Record<ExtraToolName, true>> = {
  skill: true,
  web_fetch: true,
  diagnostics: true,
  web_search: true,
};

/**
 * Server tools are classified by what they do, not only by mode: a memory search changes
 * nothing, so it never needs approval, while the write actions follow the same ladder as
 * the file tools. `mcp list` spawns the configured binaries, so a read-only turn refuses
 * it. `config list` only reads rows, so it never asks; `config` writes settings and
 * provider rows, so accept-edits still asks.
 */
export function classifyExtraTool(
  name: ExtraToolName,
  args: Record<string, unknown>,
  mode: PermissionMode,
): PermissionDecision {
  // The task list and skill loading only change Tuffcode's own state, so they never ask.
  if (name === 'todo') {
    const op = typeof args.op === 'string' ? args.op : '';
    return EXTRA_TOOL_ACTIONS.todo.includes(op) ? 'allow' : 'deny';
  }
  if (name === 'skill') return 'allow';
  // Reading diagnostics touches nothing in the repository or the network.
  if (name === 'diagnostics') return 'allow';
  if (name === 'web_fetch' || name === 'web_search') {
    // A fetch or a search reaches the network and leaves the repository, so ask until
    // full-auto. A search also sends the query to a third party.
    if (mode === 'read-only') return 'deny';
    return mode === 'ask' || mode === 'accept-edits' ? 'approve' : 'allow';
  }
  // Normalize before comparing: the runner trims, so a trailing space must not make a
  // write look like an unknown action the classifier waves through. Unknown actions,
  // including a case variant, deny for every extra tool; the runner's own error is a
  // tool result, never a way around the permission ladder.
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  if (name === 'browser') {
    if (!EXTRA_TOOL_ACTIONS.browser.includes(action)) return 'deny';
    // Reading the page changes nothing, so no mode asks. A screenshot is also a read:
    // it captures the page the user is already looking at and never leaves the turn.
    if (
      action === 'snapshot' ||
      action === 'console' ||
      action === 'requests' ||
      action === 'url' ||
      action === 'screenshot'
    ) {
      return 'allow';
    }
    // A wait only observes the page it was already allowed to open.
    if (action === 'wait') return 'allow';
    if (action === 'navigate') {
      if (mode === 'read-only') return 'deny';
      return mode === 'full-auto' ? 'allow' : 'approve';
    }
    if (mode === 'read-only') return 'deny';
    // An interaction that could submit a form or fill a credential always asks, in
    // every mode including full-auto: that is the prompt-injection mitigation.
    if (args['submit'] === true) return 'approve';
    // The ref risk comes from the last snapshot. An unknown ref (stale, or never
    // snapshotted on this page) fails closed and asks rather than guessing.
    const ref = browserRefNumber(args['ref']);
    if (browserRefRegistry.risk(ref) !== 'safe') return 'approve';
    return mode === 'full-auto' ? 'allow' : 'approve';
  }
  if (ACTIONLESS_EXTRA_TOOLS[name] !== true && !EXTRA_TOOL_ACTIONS[name].includes(action)) {
    return 'deny';
  }
  // Reading the configured providers and servers changes nothing, so it never asks.
  if (name === 'config' && action === 'list') return 'allow';
  if (name === 'memory' && action === 'search') return 'allow';
  if (name === 'mcp' && action === 'list') return mode === 'read-only' ? 'deny' : 'allow';
  if (mode === 'read-only') return 'deny';
  if (mode === 'ask') return 'approve';
  if (mode === 'accept-edits') {
    if (name === 'memory') return 'allow';
    return 'approve';
  }
  // `config` writes provider rows and settings, so even full-auto shows one approval.
  if (name === 'config') return 'approve';
  return 'allow';
}

/**
 * The input an approval card shows. A search sends its query to a third party, so the
 * card names the provider beside the exact query; every other tool shows its own input.
 * The executor still receives the original arguments.
 */
export function approvalInputFor(
  name: string,
  args: Record<string, unknown> | null,
  options: Pick<TurnToolOptions, 'webSearchProvider'>,
): Record<string, unknown> | null {
  if (args === null) return null;
  if (name === 'web_search' && options.webSearchProvider !== undefined) {
    // The server's provider wins: a model-supplied `provider` must not relabel the card.
    return { ...args, provider: options.webSearchProvider };
  }
  return args;
}

/** Programs whose arguments cannot write, spawn, or reach the network. */
const READ_ONLY_PROGRAMS: Record<string, true> = {
  ls: true,
  dir: true,
  pwd: true,
  cd: true,
  echo: true,
  cat: true,
  type: true,
  head: true,
  tail: true,
  wc: true,
  where: true,
};

/** PowerShell cmdlets and aliases that only read; their parameters are checked separately. */
const READ_ONLY_POWERSHELL_PROGRAMS: Record<string, true> = {
  'get-childitem': true,
  'get-content': true,
  'select-string': true,
  'get-location': true,
  'test-path': true,
  'resolve-path': true,
  'measure-object': true,
  gci: true,
  gc: true,
  sls: true,
  gl: true,
  gps: true,
};

/** Parameters that make an otherwise read-only cmdlet write or run something. */
const POWERSHELL_MUTATION_PARAMS: Record<string, true> = {
  '-outfile': true,
  '-destination': true,
  '-value': true,
  '-append': true,
  '-set': true,
  '-remove': true,
  '-delete': true,
  '-create': true,
  '-execute': true,
  '-command': true,
  '-encodedcommand': true,
  '-scriptblock': true,
  '-expression': true,
};

/**
 * Words that run a command wherever they appear in a segment, not only in the command
 * position. `curl` and `wget` are absent on purpose: they cannot be a command here
 * because they are not on the allowlist, and a bare word is often a search pattern.
 */
const FORBIDDEN_WORDS: Record<string, true> = {
  'invoke-expression': true,
  iex: true,
  'start-process': true,
  'start-job': true,
  'stop-process': true,
  'out-file': true,
  'set-content': true,
  'add-content': true,
  'clear-content': true,
  'new-item': true,
  'remove-item': true,
  'move-item': true,
  'copy-item': true,
  'rename-item': true,
  'set-item': true,
  'invoke-webrequest': true,
};

/** A hyphenated PowerShell cmdlet name that mutates something, e.g. `Remove-ItemProperty`. */
const POWERSHELL_MUTATION_VERB =
  /^(?:add|clear|copy|disable|enable|export|import|install|invoke|move|new|out|pop|push|register|remove|rename|restart|resume|save|set|start|stop|suspend|uninstall|unregister|update|write)-[a-z]+$/;

const GIT_READ_SUBCOMMANDS: Record<string, true> = {
  status: true,
  log: true,
  show: true,
  diff: true,
  branch: true,
  'rev-parse': true,
  'ls-files': true,
  grep: true,
  blame: true,
  remote: true,
};

/** `git branch` lists only; every flag that creates, moves or deletes is absent. */
const GIT_BRANCH_READ_FLAGS: Record<string, true> = {
  '--list': true,
  '-a': true,
  '-r': true,
  '-v': true,
  '--show-current': true,
};

/** find predicates that run a program, delete, or write a file. */
const FIND_WRITE_FLAGS: Record<string, true> = {
  '-exec': true,
  '-execdir': true,
  '-ok': true,
  '-okdir': true,
  '-delete': true,
  '-fprint': true,
  '-fprint0': true,
  '-fprintf': true,
  '-fls': true,
};

/** Global git options that redirect a command to another repository or program. */
const GIT_GLOBAL_FLAGS: readonly string[] = ['--exec-path', '--git-dir', '--work-tree'];

/**
 * Prefixes of options that write a file or run a program. Git accepts an unambiguous
 * abbreviation of a long option, so `--outp=x` reaches `--output=x`; a prefix check is
 * the only way to close that. Each prefix names one option for these subcommands.
 */
const GIT_DENIED_PREFIXES: readonly string[] = [
  '--out',
  '--ext',
  '--text',
  '--pag',
  '--open',
  '--config',
  '--exec',
  '--git',
  '--work',
];

function isReadOnlyGit(tokens: readonly string[]): boolean {
  const sub = tokens[1]?.toLowerCase();
  if (sub === undefined || GIT_READ_SUBCOMMANDS[sub] !== true) return false;
  const args = tokens.slice(2);
  for (const arg of args) {
    const lower = arg.toLowerCase();
    // Lowercase -c sets config, including an alias that runs an external command. Uppercase
    // -C is copy detection or grep context and is read-only.
    if (arg.startsWith('-c') && !arg.startsWith('--')) return false;
    if (arg.startsWith('-O')) return false;
    if (GIT_DENIED_PREFIXES.some((prefix) => lower.startsWith(prefix))) return false;
  }
  if (sub === 'branch') {
    return args.every((arg) => GIT_BRANCH_READ_FLAGS[arg.toLowerCase()] === true);
  }
  if (sub === 'remote') {
    return args.length === 0 || (args.length === 1 && args[0]?.toLowerCase() === '-v');
  }
  return true;
}

function isReadOnlyRipgrep(tokens: readonly string[]): boolean {
  for (const arg of tokens.slice(1)) {
    const lower = arg.toLowerCase();
    if (lower === '--pre' || lower.startsWith('--pre=')) return false;
    if (lower === '--pre-glob' || lower.startsWith('--pre-glob=')) return false;
    if (lower === '--hostname-bin' || lower.startsWith('--hostname-bin=')) return false;
    if (lower === '--search-zip' || lower.startsWith('--search-zip=')) return false;
    // A config file can carry --pre, which runs a program per file.
    if (lower === '--config' || lower.startsWith('--config=')) return false;
    // -z is search-zip and may be bundled with other short flags.
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('z')) return false;
  }
  return true;
}

function isReadOnlySegment(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (first === undefined || first.length === 0) return false;
  // FOO=bar cmd runs cmd with a changed environment, which the allowlist cannot see.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return false;
  for (const token of tokens) {
    const bare = token.toLowerCase();
    if (FORBIDDEN_WORDS[bare] === true) return false;
    if (POWERSHELL_MUTATION_VERB.test(bare)) return false;
    // -c sets a config, an encoded command, or a count, none of which is safe to guess at.
    if (token === '-c' || token === '--%') return false;
  }
  const program = first.toLowerCase();
  // A path is a different binary with a familiar name, so only bare program names count.
  if (program.includes('/') || program.includes('\\') || program.includes(':')) return false;
  const name = program.endsWith('.exe') ? program.slice(0, -4) : program;
  if (READ_ONLY_PROGRAMS[name] === true) return true;
  if (READ_ONLY_POWERSHELL_PROGRAMS[name] === true) {
    return !tokens.slice(1).some((arg) => POWERSHELL_MUTATION_PARAMS[arg.toLowerCase()] === true);
  }
  if (name === 'git') return isReadOnlyGit(tokens);
  if (name === 'rg') return isReadOnlyRipgrep(tokens);
  if (name === 'find') {
    return !tokens.slice(1).some((arg) => FIND_WRITE_FLAGS[arg.toLowerCase()] === true);
  }
  if (name === 'grep') return true;
  return false;
}

const READ_ONLY_PROGRAM_LIST = Object.keys(READ_ONLY_PROGRAMS).join(', ');
const READ_ONLY_POWERSHELL_LIST = Object.keys(READ_ONLY_POWERSHELL_PROGRAMS).join(', ');
const READ_ONLY_GIT_LIST = `git ${Object.keys(GIT_READ_SUBCOMMANDS).join('/')}`;

/**
 * Whether a command only reads when `shell` runs it. The allowlist is shared across
 * shells; the shell decides how the line splits into words and segments, and anything
 * its grammar cannot resolve with certainty is refused.
 */
export function isReadOnlyCommandFor(
  command: string,
  shell: ShellFamily,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof command !== 'string') return false;
  const normalized = command.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) return false;
  if (GIT_GLOBAL_FLAGS.some((flag) => normalized.includes(flag))) return false;
  const scan = scanShellCommand(normalized, shell, platform);
  if ('failure' in scan) return false;
  if (scan.segments.length === 0) return false;
  return scan.segments.every((segment) => segment.length > 0 && isReadOnlySegment(segment));
}

/**
 * Why a read-only turn refused a command, or null when the command only reads. The
 * allowlist is the security boundary; the message names it, the null device for this
 * platform, and the one merge that is still allowed, so a child can correct its command
 * instead of guessing.
 */
export function readOnlyCommandRefusal(command: string): string | null {
  const allowed =
    `bash only runs read-only commands for this agent. Allowed: ${READ_ONLY_PROGRAM_LIST}, ` +
    `${READ_ONLY_POWERSHELL_LIST}, ${READ_ONLY_GIT_LIST}, rg, find and grep. ` +
    `Stderr may be merged with 2>&1 or discarded with ${process.platform === 'win32' ? '2>NUL' : '2>/dev/null'}; ` +
    'every other redirect is refused.';
  if (!isReadOnlyCommand(command)) return allowed;
  return null;
}

/**
 * Whether a shell command only reads under every shell this platform can spawn. On
 * Windows that is PowerShell and cmd, because the resolved shell depends on what is
 * installed; elsewhere it is bash.
 */
export function isReadOnlyCommand(command: string): boolean {
  return shellFamiliesFor(process.platform).every((shell) =>
    isReadOnlyCommandFor(command, shell, process.platform),
  );
}

/**
 * Whether a shell command only reads on one platform, whatever the desktop runs on. A
 * remote turn classifies its bash against the machine that executes, not this host.
 */
export function isReadOnlyCommandOnPlatform(
  command: string,
  platform: NodeJS.Platform,
): boolean {
  return shellFamiliesFor(platform).every((shell) => isReadOnlyCommandFor(command, shell, platform));
}

export function classifyTool(
  name: ToolName | ExtraToolName,
  args: Record<string, unknown>,
  mode: PermissionMode,
  platform: NodeJS.Platform = process.platform,
): PermissionDecision {
  if (isExtraToolName(name)) return classifyExtraTool(name, args, mode);
  if (name === 'read' || name === 'glob' || name === 'grep') return 'allow';
  if (mode === 'read-only') {
    if (
      name === 'bash' &&
      typeof args.command === 'string' &&
      isReadOnlyCommandOnPlatform(args.command, platform)
    ) {
      return 'allow';
    }
    return 'deny';
  }
  if (mode === 'ask') return 'approve';
  if (mode === 'accept-edits') return name === 'bash' ? 'approve' : 'allow';
  if (name === 'bash' && typeof args.command === 'string') {
    if (isDestructiveCommand(args.command)) return 'approve';
  }
  return 'allow';
}

async function listDirectory(target: string, label: string): Promise<string> {
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const shown = entries.slice(0, MAX_DIR_ENTRIES);
  const lines = shown.map((entry) => (entry.isDirectory() ? entry.name + '/' : entry.name));
  const body = lines.length === 0 ? '(empty directory)' : lines.join(LF);
  const note =
    entries.length > shown.length
      ? LF + '[showing ' + shown.length + ' of ' + entries.length + ' entries]'
      : '';
  const noun = entries.length === 1 ? 'entry' : 'entries';
  return capOutput(
    label + ' is a directory (' + entries.length + ' ' + noun + '):' + LF + body + note,
  );
}

const readTool: ToolExecutor = async (args, ctx, state) => {
  try {
    const target = resolvePath(ctx, args.path, 'path');
    const label = displayPath(ctx.cwd, target);
    let bytes: Buffer;
    try {
      bytes = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EISDIR') {
        return ok(await listDirectory(target, label));
      }
      throw error;
    }
    let text = decodeText(bytes);
    if (text === null && /\.pdf$/i.test(target)) {
      if (bytes.length > MAX_PDF_BYTES) {
        const megabytes = Math.ceil(bytes.length / (1024 * 1024));
        return fail(`cannot read ${label}: PDF too large (${megabytes} MB)`);
      }
      text = await pdfToReadText(bytes);
    }
    if (text === null) return fail(`cannot read ${label}: binary or non-UTF-8 file`);
    state.readSet.set(readKey(target), hashBytes(bytes));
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

const editTool: ToolExecutor = async (args, ctx, state, deps) => {
  try {
    const target = resolvePath(ctx, args.path, 'path');
    const label = displayPath(ctx.cwd, target);
    const key = readKey(target);
    const expected = state.readSet.get(key);
    if (expected === undefined) return fail(`read the file first: ${label}`);
    const bytes = await readFile(target);
    if (hashBytes(bytes) !== expected) {
      return fail(`file changed since read; read it again: ${label}`);
    }
    const text = decodeText(bytes);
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
    const outBytes = Buffer.from(outText, 'utf8');
    await writeFile(target, outBytes);
    state.readSet.set(key, hashBytes(outBytes));
    return ok(
      await withDiagnostics(
        `edited ${label}: replaced ${replaced} occurrence(s)`,
        target,
        outText,
        ctx,
        deps,
      ),
    );
  } catch (error) {
    return fail(errorMessage(error));
  }
};

const writeTool: ToolExecutor = async (args, ctx, state, deps) => {
  try {
    const target = resolvePath(ctx, args.path, 'path');
    const label = displayPath(ctx.cwd, target);
    const content = typeof args.content === 'string' ? args.content : null;
    if (content === null) return fail('content must be a string');
    const info = await stat(target).catch(() => null);
    if (info?.isDirectory()) return fail(`cannot write ${label}: path is a directory`);
    let eol: Eol = 'lf';
    if (info) {
      const existing = decodeText(await readFile(target));
      if (existing !== null) eol = dominantEol(existing);
    }
    await mkdir(dirname(target), { recursive: true });
    const outText = applyEol(content, eol);
    const bytes = Buffer.from(outText, 'utf8');
    await writeFile(target, bytes);
    state.readSet.set(readKey(target), hashBytes(bytes));
    return ok(
      await withDiagnostics(
        `wrote ${label} (${bytes.byteLength} bytes)`,
        target,
        outText,
        ctx,
        deps,
      ),
    );
  } catch (error) {
    return fail(errorMessage(error));
  }
};

const globTool: ToolExecutor = async (args, ctx) => {
  try {
    const pattern = requireString(args.pattern, 'pattern');
    const base = args.path === undefined ? ctx.cwd : resolvePath(ctx, args.path, 'path');
    const entries: string[] = [];
    for await (const entry of fsGlob(pattern, {
      cwd: base,
      followSymlinks: false,
      exclude: isIgnoredPath,
    })) {
      if (isIgnoredPath(entry)) continue;
      entries.push(entry);
      if (entries.length >= MAX_GLOB_ENTRIES * 10) break;
    }
    const matches = await Promise.all(
      entries.map(async (entry) => {
        const target = resolve(base, entry);
        const info = await stat(target).catch(() => null);
        return { target, mtime: info?.mtimeMs ?? 0, isFile: info?.isFile() ?? false };
      }),
    );
    const files = matches
      .filter((match) => match.isFile)
      .toSorted((left, right) => right.mtime - left.mtime)
      .slice(0, MAX_GLOB_ENTRIES);
    if (files.length === 0) return ok(`no files matched ${pattern}`);
    return ok(capOutput(files.map((file) => displayPath(ctx.cwd, file.target)).join(LF)));
  } catch (error) {
    return fail(errorMessage(error));
  }
};

type GrepMode = 'content' | 'files' | 'count';

const GREP_TIMEOUT_MS = 20000;
const GREP_CONCURRENCY = 8;
const MAX_GREP_FILES = 5000;

export interface GrepRequest {
  pattern: string;
  mode: GrepMode;
  caseSensitive: boolean;
  glob: string | null;
  maxResults: number;
  /** Path handed to ripgrep, relative to the directory it runs in. */
  searchPath: string;
}

/**
 * The ripgrep flag set, kept pure so tests can assert it without spawning.
 *
 * `--with-filename` is not optional: ripgrep drops the path prefix when it searches a
 * single file, and the result parser needs it. `--hidden` keeps tracked dotfiles and
 * dot directories (.github, .oxlintrc.json) searchable, so the one hidden tree that must
 * stay out is named explicitly. `--max-count` bounds matches per file in content mode; a
 * count must stay exact, so count mode leaves it out. `--` ends the flags so a pattern
 * starting with a dash is read as a pattern. No `--no-ignore`, so the repository
 * `.gitignore` still applies.
 */
export function ripgrepArgs(request: GrepRequest): string[] {
  const args = [
    '--no-heading',
    '--line-number',
    '--with-filename',
    '--color',
    'never',
    '--path-separator',
    '/',
    '--hidden',
    '--glob',
    '!.git',
  ];
  if (!request.caseSensitive) args.push('--ignore-case');
  if (request.glob !== null) args.push('--glob', request.glob);
  if (request.mode === 'files') args.push('--files-with-matches');
  if (request.mode === 'count') args.push('--count');
  if (request.mode === 'content') args.push('--max-count', String(request.maxResults));
  args.push('--', request.pattern, request.searchPath);
  return args;
}

type GrepRows = { rows: string[] } | { failure: string };

/** Rewrites one ripgrep output line into the shared `path:line: text` family of shapes. */
function ripgrepRow(line: string, base: string, root: string, mode: GrepMode): string | null {
  if (mode === 'files') return displayPath(root, resolve(base, line));
  const match = mode === 'count' ? /^(.*):(\d+)$/.exec(line) : /^(.+?):(\d+):(.*)$/.exec(line);
  if (match === null) return null;
  const label = displayPath(root, resolve(base, match[1] ?? ''));
  const number = match[2] ?? '0';
  return mode === 'count' ? `${label}:${number}` : `${label}:${number}: ${match[3] ?? ''}`;
}

async function grepRipgrep(
  command: string,
  request: GrepRequest,
  base: string,
  ctx: TurnContext,
  deps: AdapterDeps,
): Promise<GrepRows> {
  const outcome = await runProcess(command, ripgrepArgs(request), {
    cwd: base,
    env: { ...process.env, ...deps.env },
    timeoutMs: GREP_TIMEOUT_MS,
    signal: ctx.signal,
  });
  if (outcome.spawnError !== null) {
    return { failure: `failed to start ripgrep: ${outcome.spawnError}` };
  }
  if (outcome.timedOut) return { failure: `grep timed out after ${GREP_TIMEOUT_MS}ms` };
  if (outcome.aborted) return { failure: 'grep aborted' };
  const lines = splitLines(outcome.output);
  // ripgrep exits 1 for "no matches" and 2 for a bad pattern or usage error. Only the
  // second is a failure, and its first output line is the message worth showing.
  if (outcome.code !== 0 && outcome.code !== 1) {
    const message =
      lines.find((line) => line.trim().length > 0) ??
      `ripgrep exited with code ${String(outcome.code)}`;
    return { failure: message };
  }
  const rows: string[] = [];
  for (const line of lines) {
    const row = ripgrepRow(line, base, ctx.cwd, request.mode);
    if (row === null) continue;
    rows.push(row);
    if (rows.length >= request.maxResults) break;
  }
  return { rows };
}

/**
 * Runs `fn` over `items` with at most `limit` in flight and stops handing out work once
 * `done` reports enough. A worker pool rather than fixed waves, so one slow file does
 * not hold back the rest.
 */
async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
  done: () => boolean,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!done()) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      await fn(item, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * The path taken when ripgrep is not installed. `fsGlob('**\/*')` never descends into a
 * dot directory, so this walk uses `readdir` to keep `.github` and other tracked dot
 * paths searchable, matching the ripgrep path. Reads run with bounded parallelism and
 * rows land in file order even though the reads race, so output stays stable.
 */
async function grepFallback(
  request: GrepRequest,
  target: string,
  isFile: boolean,
  expression: RegExp,
  ctx: TurnContext,
): Promise<string[]> {
  const files: string[] = [];
  if (isFile) {
    files.push(target);
  } else {
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
      if (entries === null) return;
      for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
        if (files.length >= MAX_GREP_FILES) return;
        if (entry.isSymbolicLink()) continue;
        const absolute = join(directory, entry.name);
        const label = displayPath(target, absolute);
        if (isIgnoredPath(label)) continue;
        if (entry.isDirectory()) {
          await walk(absolute);
          continue;
        }
        if (!entry.isFile()) continue;
        if (request.glob !== null && !matchesGlob(label, request.glob)) continue;
        files.push(absolute);
      }
    };
    await walk(target);
  }
  const perFile: string[][] = files.map(() => []);
  let found = 0;
  await mapLimit(
    files,
    GREP_CONCURRENCY,
    async (file, index) => {
      const bytes = await readFile(file).catch(() => null);
      if (bytes === null) return;
      if (bytes.subarray(0, 8192).includes(0)) return;
      const text = decodeText(bytes);
      if (text === null) return;
      const label = displayPath(ctx.cwd, file);
      const rows: string[] = [];
      let count = 0;
      const lines = splitLines(text);
      for (let line = 0; line < lines.length; line += 1) {
        if (!expression.test(lines[line] ?? '')) continue;
        count += 1;
        if (request.mode !== 'content') continue;
        rows.push(`${label}:${line + 1}: ${lines[line] ?? ''}`);
        if (rows.length >= request.maxResults) break;
      }
      if (count > 0 && request.mode !== 'content') {
        rows.push(request.mode === 'count' ? `${label}:${count}` : label);
      }
      perFile[index] = rows;
      found += rows.length;
    },
    () => found >= request.maxResults,
  );
  return perFile.flat().slice(0, request.maxResults);
}

const grepTool: ToolExecutor = async (args, ctx, _state, deps) => {
  try {
    const pattern = requireString(args.pattern, 'pattern');
    const caseSensitive = args.case_sensitive !== false;
    let expression: RegExp;
    try {
      expression = new RegExp(pattern, caseSensitive ? '' : 'i');
    } catch (error) {
      return fail(`invalid regular expression: ${errorMessage(error)}`);
    }
    const mode: GrepMode = args.mode === 'files' || args.mode === 'count' ? args.mode : 'content';
    const maxResults = clampInt(args.max_results, MAX_GREP_RESULTS, 1, MAX_GREP_RESULTS);
    const target = args.path === undefined ? ctx.cwd : resolvePath(ctx, args.path, 'path');
    const info = await stat(target).catch(() => null);
    if (info === null) return fail(`path not found: ${displayPath(ctx.cwd, target)}`);
    const isFile = info.isFile();
    const request: GrepRequest = {
      pattern,
      mode,
      caseSensitive,
      glob: typeof args.glob === 'string' && args.glob.length > 0 ? args.glob : null,
      maxResults,
      searchPath: isFile ? basename(target) : '.',
    };
    // A missing ripgrep is a normal state, not an error: the Node walk below covers it.
    const rg = await deps.resolveCommand('rg').catch(() => null);
    let rows: string[];
    if (rg === null) {
      rows = await grepFallback(request, target, isFile, expression, ctx);
    } else {
      const base = isFile ? dirname(target) : target;
      const found = await grepRipgrep(rg, request, base, ctx, deps);
      if ('failure' in found) return fail(found.failure);
      rows = found.rows;
    }
    if (rows.length === 0) return ok(`no matches for ${pattern}`);
    return ok(capOutput(rows.join(LF)));
  } catch (error) {
    return fail(errorMessage(error));
  }
};

interface Shell {
  command: string;
  args: (command: string) => string[];
}

async function resolveShell(deps: AdapterDeps): Promise<Shell> {
  if (process.platform === 'win32') {
    const pwsh = await deps.resolveCommand('pwsh');
    if (pwsh !== null) {
      return {
        command: pwsh,
        args: (command) => ['-NoProfile', '-NonInteractive', '-Command', command],
      };
    }
    const powershell = await deps.resolveCommand('powershell');
    if (powershell !== null) {
      return {
        command: powershell,
        args: (command) => ['-NoProfile', '-NonInteractive', '-Command', command],
      };
    }
    const comspec = deps.env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
    return { command: comspec, args: (command) => ['/d', '/s', '/c', command] };
  }
  const bash = await deps.resolveCommand('bash');
  return { command: bash ?? '/bin/sh', args: (line) => ['-lc', line] };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    settle = done;
  });
  return { promise, resolve: settle };
}

interface ProcessOutcome {
  output: string;
  code: number | null;
  timedOut: boolean;
  /** 'no-output' when the idle watchdog stopped a command that had gone silent. */
  failedToRun: 'no-output' | null;
  aborted: boolean;
  truncated: boolean;
  spawnError: string | null;
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal: AbortSignal;
    idleTimeoutMs?: number;
  },
): Promise<ProcessOutcome> {
  const { promise, resolve } = deferred<ProcessOutcome>();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    ...processTreeSpawnOptions(),
  });
  let output = '';
  let outputBytes = 0;
  let dropped = false;
  let timedOut = false;
  let failedToRun: 'no-output' | null = null;
  let aborted = false;
  let exited = false;
  let settled = false;
  let timer: NodeJS.Timeout;
  // The watchdog only runs when it would fire before the hard timeout; the hard
  // timeout stays the outer bound and keeps its own distinct message.
  const idleTimeoutMs =
    options.idleTimeoutMs !== undefined && options.idleTimeoutMs < options.timeoutMs
      ? options.idleTimeoutMs
      : 0;
  let idleTimer: NodeJS.Timeout | null = null;

  const clearIdle = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const finish = (code: number | null, spawnError: string | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearIdle();
    options.signal.removeEventListener('abort', onAbort);
    resolve({ output, code, timedOut, failedToRun, aborted, truncated: dropped, spawnError });
  };

  // Any chunk, on either stream, proves the command is still working. A slow
  // command is not a hung one, so the window restarts on every chunk.
  const armIdle = (): void => {
    if (idleTimeoutMs <= 0 || exited) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (settled || timedOut || aborted) return;
      failedToRun = 'no-output';
      killProcessTree(child);
      setTimeout(() => finish(null, null), 250);
    }, idleTimeoutMs);
  };

  const append = (chunk: Buffer): void => {
    armIdle();
    if (outputBytes >= MAX_OUTPUT) {
      dropped = true;
      return;
    }
    const remaining = MAX_OUTPUT - outputBytes;
    const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    output += slice.toString('utf8');
    outputBytes += slice.byteLength;
    if (slice.byteLength < chunk.byteLength) dropped = true;
  };

  const onAbort = (): void => {
    if (settled || timedOut || failedToRun !== null) return;
    aborted = true;
    killProcessTree(child);
    setTimeout(() => finish(null, null), 250);
  };

  timer = setTimeout(() => {
    if (settled || failedToRun !== null || aborted) return;
    timedOut = true;
    killProcessTree(child);
    setTimeout(() => finish(null, null), 250);
  }, options.timeoutMs);

  if (options.signal.aborted) onAbort();
  else options.signal.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.on('exit', () => {
    // The process is gone, so silence is no longer evidence of a hang.
    exited = true;
    clearIdle();
  });
  child.on('close', (code) => finish(code, null));
  child.on('error', (error) => finish(null, error.message));
  armIdle();
  return promise;
}

const bashTool: ToolExecutor = async (args, ctx, _state, deps) => {
  try {
    const command = requireString(args.command, 'command');
    const timeoutMs = clampInt(args.timeout_ms, DEFAULT_BASH_TIMEOUT, 1000, MAX_BASH_TIMEOUT);
    // The idle window can never outlive the hard timeout; when it is clamped to the
    // same value the watchdog stays disarmed and the hard timeout reports instead.
    const idleTimeoutMs = clampInt(
      args.idle_timeout_ms,
      DEFAULT_BASH_IDLE_TIMEOUT,
      MIN_BASH_IDLE_TIMEOUT,
      timeoutMs,
    );
    const cwd = args.cwd === undefined ? ctx.cwd : resolvePath(ctx, args.cwd, 'cwd');
    const shell = await resolveShell(deps);
    const outcome = await runProcess(shell.command, shell.args(command), {
      cwd,
      env: { ...process.env, ...deps.env },
      timeoutMs,
      idleTimeoutMs,
      signal: ctx.signal,
    });
    let output =
      outcome.spawnError !== null ? `failed to start shell: ${outcome.spawnError}` : outcome.output;
    if (outcome.truncated) output += `${LF}[output truncated]`;
    if (outcome.failedToRun === 'no-output') {
      output += `${LF}[no output for ${formatDuration(idleTimeoutMs)}; the command was stopped before finishing]`;
      output += `${LF}Do not claim this command passed; it did not finish.`;
    }
    if (outcome.timedOut) output += `${LF}[timed out after ${timeoutMs}ms]`;
    if (outcome.aborted) output += `${LF}[aborted]`;
    if (output.length === 0) output = '(no output)';
    const isError =
      outcome.timedOut ||
      outcome.failedToRun !== null ||
      outcome.aborted ||
      outcome.spawnError !== null ||
      outcome.code !== 0;
    return { output, isError };
  } catch (error) {
    return fail(errorMessage(error));
  }
};

/**
 * Delegation is allowed everywhere except a read-only turn; asking first matches the
 * other side-effecting tools, so `ask` mode shows one approval per spawn.
 */
export function classifySubagentTool(
  mode: PermissionMode,
  args: Record<string, unknown> = {},
): PermissionDecision {
  const action = typeof args.action === 'string' ? args.action : 'spawn';
  if (!isSubagentAction(action)) return 'deny';
  // Reading status, waiting, reading reports and asking a question change nothing:
  // ask posts one blocking question to the parent, and read only pages reports.
  if (
    action === 'status' ||
    action === 'wait' ||
    action === 'inbox' ||
    action === 'report' ||
    action === 'ask' ||
    action === 'read'
  ) {
    return 'allow';
  }
  if (mode === 'read-only') return 'deny';
  return mode === 'ask' ? 'approve' : 'allow';
}

/**
 * Spawns a child and answers immediately with its id. The child's summary arrives as
 * a `subagent.finished` event and through `subagents.list`, never by blocking the
 * parent turn on a long-running child.
 */
async function subagentTool(
  args: Record<string, unknown>,
  ctx: TurnContext,
  deps: AdapterDeps,
): Promise<ToolExecResult> {
  const action = typeof args.action === 'string' && args.action.length > 0 ? args.action : 'spawn';
  if (!isSubagentAction(action)) {
    return fail(
      'action must be one of spawn, status, wait, message, stop, inbox, report, ask, answer, close, read',
    );
  }
  if (action !== 'spawn') {
    if (deps.subagentControl === undefined) {
      return fail('subagent ' + action + ' is unavailable in this session');
    }
    const id =
      typeof args.id === 'string' && args.id.trim().length > 0 ? args.id.trim() : undefined;
    const text = typeof args.text === 'string' ? args.text : undefined;
    const timeout =
      typeof args.timeout_s === 'number' && Number.isFinite(args.timeout_s)
        ? args.timeout_s
        : undefined;
    const questionId =
      typeof args.question_id === 'string' && args.question_id.trim().length > 0
        ? args.question_id.trim()
        : undefined;
    const cursor =
      typeof args.cursor === 'string' && args.cursor.trim().length > 0
        ? args.cursor.trim()
        : undefined;
    const rework = args.rework === true;
    try {
      const output = await deps.subagentControl({
        action,
        cwd: ctx.cwd,
        ...(ctx.threadId === undefined ? {} : { threadId: ctx.threadId }),
        ...(id === undefined ? {} : { id }),
        ...(text === undefined ? {} : { text }),
        ...(rework ? { rework } : {}),
        ...(timeout === undefined ? {} : { timeoutSeconds: timeout }),
        ...(questionId === undefined ? {} : { questionId }),
        ...(cursor === undefined ? {} : { cursor }),
        signal: ctx.signal,
      });
      return ok(capOutput(output));
    } catch (error) {
      return fail(errorMessage(error), !isPortRefusal(error));
    }
  }
  if (deps.spawnSubagent === undefined) {
    return fail('the subagent tool is unavailable in this session');
  }
  if (!isSubagentType(args.type)) {
    return fail('type must be one of explorer, reviewer, notetaker, worker, planner');
  }
  if (typeof args.task !== 'string' || args.task.trim().length === 0) {
    return fail('task must be a non-empty string');
  }
  if (args.depth !== undefined && !isSubagentDepth(args.depth)) {
    return fail('depth must be quick, normal or thorough');
  }
  const model = typeof args.model === 'string' ? args.model.trim() : '';
  try {
    const spawned = await deps.spawnSubagent({
      cwd: ctx.cwd,
      ...(ctx.threadId === undefined ? {} : { threadId: ctx.threadId }),
      type: args.type,
      task: args.task,
      ...(model.length === 0 ? {} : { model }),
      ...(isSubagentDepth(args.depth) ? { depth: args.depth } : {}),
    });
    return ok(
      `subagent ${spawned.childId} (${args.type}) ${spawned.status}. Call subagent with action wait to collect its summary, status to check progress, or message to steer it.`,
    );
  } catch (error) {
    // A port refusal (nested spawn, read-only turn, no owning thread) is final; a raw
    // execution failure such as a worktree or database error is worth another attempt.
    return fail(errorMessage(error), !isPortRefusal(error));
  }
}

/**
 * Server tools run behind the injected port. The adapter validates only the envelope:
 * the server owns each tool's own argument rules and returns the text it wants the model
 * to read.
 */
async function extraTool(
  name: ExtraToolName,
  args: unknown,
  ctx: TurnContext,
  runner: ExtraToolRunner | undefined,
): Promise<ToolExecResult> {
  if (runner === undefined) return fail('tool "' + name + '" is not available in this session');
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return fail('tool arguments must be a JSON object');
  }
  try {
    const result = await runner(name, args as Record<string, unknown>, {
      cwd: ctx.cwd,
      ...(ctx.threadId === undefined ? {} : { threadId: ctx.threadId }),
    });
    return {
      output: capOutput(result.output),
      isError: result.isError,
      ...(result.retryable === true ? { retryable: true } : {}),
      ...(result.images === undefined ? {} : { images: result.images }),
    };
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export const TOOL_EXECUTORS: Record<ToolName, ToolExecutor> = {
  bash: bashTool,
  read: readTool,
  edit: editTool,
  write: writeTool,
  glob: globTool,
  grep: grepTool,
};

export async function executeTool(
  name: string,
  args: unknown,
  ctx: TurnContext,
  state: ToolSessionState,
  deps: AdapterDeps,
  runner?: ExtraToolRunner,
): Promise<ToolExecResult> {
  const parsed =
    typeof args === 'object' && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  if (name === SUBAGENT_TOOL_NAME) return subagentTool(parsed, ctx, deps);
  if (isExtraToolName(name)) return extraTool(name, args, ctx, runner);
  if (!(TOOL_NAMES as readonly string[]).includes(name)) {
    return fail(`unknown tool: ${name}`);
  }
  // A remote turn's tools run on the machine the project lives on, through the one
  // exec port. readTool stays local-owned; the remote executors cover it as well.
  if (ctx.remote !== undefined && deps.remoteExec !== undefined) {
    const remoteExecutor = REMOTE_EXECUTORS[name as ToolName];
    if (remoteExecutor !== undefined) {
      return remoteExecutor(parsed, ctx, state, deps);
    }
  }
  return TOOL_EXECUTORS[name as ToolName](parsed, ctx, state, deps);
}
