import type {
  ApprovalChoice,
  PermissionMode,
  ProviderKind,
  SubagentDepth,
  SubagentType,
  ToolProfile,
} from './entities.js';
import type { AdapterEvent } from './events.js';

export interface TurnContext {
  turnId: string;
  cwd: string;
  systemPrompt: string;
  /**
   * The cacheable head of `systemPrompt`: base, custom instructions, project rules and
   * skills, with none of the per-turn blocks. Providers that support prompt caching
   * mark it as a breakpoint so a changing memory block does not invalidate it.
   */
  systemPromptStatic?: string;
  permissionMode: PermissionMode;
  model: string;
  brainSlice: string;
  /**
   * One entry per user attachment. `path` is a resolved file inside the worktree;
   * `data` is base64 the renderer already encoded, with `mimeType` naming the format.
   */
  attachments: TurnAttachment[];
  /** True when the turn's model can read images; adapters inline them only then. */
  vision: boolean;
  signal: AbortSignal;
  /** Tool names the user enabled in settings; unset means every harness tool. */
  toolAllowlist?: string[];
  /** Output token cap for this turn; unset leaves the adapter's configured default. */
  maxOutputTokens?: number;
  /** The thread the turn belongs to, so server tools attribute work without guessing. */
  threadId?: string;
  /** Reasoning level for this turn (`none` disables thinking); unset keeps the adapter default. */
  reasoningEffort?: string;
  /** Which server tools this turn offers; unset keeps the adapter's construction-time choice. */
  toolOptions?: TurnToolOptions;
  /** Set only for subagent child threads: the tools their type may be offered and use. */
  toolProfile?: ToolProfile;
  /**
   * The turn's shared retry allowance. The runner creates one per turn so a client
   * retry and a later request on the same turn draw from one counter. Out-of-turn
   * callers leave it unset and each request gets a fresh budget.
   */
  retryBudget?: TurnRetryBudget;
  /**
   * Set only for a turn whose project lives on a remote SSH machine: the harness tools
   * then run there. `platform` is the machine's platform, never the desktop's.
   */
  remote?: RemoteTurnContext;
}

/** Where a remote turn's tools execute. */
export interface RemoteTurnContext {
  machineId: string;
  platform: 'linux' | 'darwin';
  label: string;
}

/**
 * The server-owned port every remote harness tool routes through: one exec channel
 * (merged output, the same shape `runProcess` produces) and one SFTP write. Secrets
 * never cross it; the pool resolves them on the server side.
 */
export interface RemoteMachinePort {
  exec(request: RemoteMachineExecRequest): Promise<RemoteMachineExecResult>;
  write(request: RemoteMachineWriteRequest): Promise<void>;
}

export interface RemoteMachineExecRequest {
  machineId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

/** The same outcome shape the local `runProcess` produces. */
export interface RemoteMachineExecResult {
  output: string;
  code: number | null;
  timedOut: boolean;
  failedToRun: boolean;
  aborted: boolean;
  /** The exit-code marker never arrived (a killed or truncated stream). */
  truncated?: boolean;
  spawnError?: string;
}

export interface RemoteMachineWriteRequest {
  machineId: string;
  path: string;
  /** Base64 content the caller encoded; the pool decodes it on the machine. */
  contentBase64: string;
}

/**
 * A per-turn retry allowance shared by every provider request the turn makes.
 * Every request gets `minAttempts` attempts even when the pool is empty; retries
 * above that floor draw from a shared pool, so a long turn cannot fan out into
 * hundreds of calls.
 */
export interface TurnRetryBudget {
  readonly maxAttempts: number;
  readonly minAttempts: number;
  readonly extraRetriesSpent: number;
  readonly extraRetriesLeft: number;
  spendExtra(): boolean;
}

/** One attachment as an adapter receives it, with the source already resolved. */
export interface TurnAttachment {
  /** The display name the user saw, kept so an inline image still has a filename. */
  name?: string;
  /** Absolute path inside the worktree, for attachments that arrived as a path. */
  path?: string;
  /** Base64 payload for attachments that arrived as bytes. */
  data?: string;
  /** MIME type of `data`, and the hint that marks an attachment as an image. */
  mimeType?: string;
  /** Pixel size of an inline image, used for the context estimate. */
  width?: number;
  height?: number;
  kind: 'file' | 'image';
}

/**
 * An image a harness tool produced, carried to the model in the same turn only. It is
 * never written to SQLite or to a log: a screenshot of a signed-in page is as sensitive
 * as a secret.
 */
export interface ToolResultImage {
  /** Base64 bytes without a `data:` prefix. */
  data: string;
  /** Media type of `data`, for example `image/png`. */
  mediaType: string;
  /** Optional label for the text note a non-vision model receives instead. */
  name?: string;
}

/** Server tools a turn may offer, decided per turn from capabilities and the thread kind. */
export interface TurnToolOptions {
  /** The on-demand `diagnostics` tool; offered when the harness has a language server. */
  diagnostics?: boolean;
  subagent: boolean;
  /** mcp, memory and config. */
  extra: boolean;
  todo: boolean;
  skill: boolean;
  webFetch: boolean;
  /** Off when no search provider and key are configured, so the tool is absent. */
  webSearch: boolean;
  /** The configured provider id, shown on the approval card for a search. */
  webSearchProvider?: string;
  /** Read-only page snapshot, console, requests and url; the browser capability gates it. */
  browser: boolean;
  /** mcp tool and Claude's MCP servers; false when the connectors capability is off. */
  mcp: boolean;
}

export interface AdapterCapabilities {
  tools: boolean;
  approvals: boolean;
  resume: boolean;
  models: boolean;
  /**
   * True when `steer` adds a message to the turn that is already running. Optional so
   * a vendor CLI that cannot do it keeps declaring only the flags it supports.
   */
  steer?: boolean;
}

/** One message a live turn reads before its next model request. */
export interface SteerInput {
  steerId: string;
  text: string;
}

export interface AdapterSession {
  readonly id: string;
  readonly providerId: string;
  readonly capabilities: AdapterCapabilities;
  /**
   * The server-owned tools this session can actually execute. The runner intersects
   * this with the per-turn policy before planning a prompt, so no turn is told about a
   * tool its adapter cannot call. A vendor CLI with no tool channel reports all false.
   */
  readonly serverTools: TurnToolOptions;
  send(text: string, ctx: TurnContext): AsyncIterable<AdapterEvent>;
  approve(approvalId: string, decision: ApprovalChoice): void;
  interrupt(): Promise<void>;
  /**
   * Queues a message for the next tool step of the turn that is streaming. Returns
   * false when the session is gone or the turn already read its last step.
   */
  steer?(entry: SteerInput): boolean;
  /** Drops a queued steer the turn has not read yet; false when it is not pending. */
  cancelSteer?(steerId: string): boolean;
  /**
   * Trims the adapter's in-memory history to a summary plus the last two messages.
   * Only the harness adapters implement this; vendor CLIs report their own usage and
   * leave history to the vendor. A failed summary leaves history untouched and
   * reports zero removed.
   */
  compact?(): Promise<CompactResult>;
  dispose(): Promise<void>;
}

export interface CompactResult {
  /** Messages folded into the summary; zero when nothing was trimmed. */
  removed: number;
}

export interface AdapterLogger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** One enabled MCP server as a vendor CLI must reach it: a stdio command or an http endpoint. */
export type McpServerLaunch =
  | { type?: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http'; url: string; headers: Record<string, string> };

export interface AdapterDeps {
  logger: AdapterLogger;
  resolveCommand(name: string): Promise<string | null>;
  env: Record<string, string | undefined>;
  /**
   * Spawns a typed subagent for the parent turn that owns `cwd`. The harness passes
   * the turn cwd because the adapter never sees the thread id; the server resolves
   * the parent thread from the worktree and rejects nested or read-only turns.
   */
  spawnSubagent?(request: SubagentToolRequest): Promise<SubagentToolResult>;
  /**
   * Every subagent action other than spawn (status, wait, message, stop, inbox, report,
   * ask, answer, close, read). Returns the text the model reads.
   */
  subagentControl?(request: SubagentControlRequest): Promise<string>;
  /**
   * Runs one of the server-owned tools (`mcp`, `memory`, `config`) for a turn. The
   * harness passes the turn cwd because the server resolves the thread from it. When
   * unset the harness offers no extra tools and a stray call is answered as unavailable.
   */
  extraTool?: ExtraToolRunner;
  /**
   * Enabled stdio MCP servers keyed by unique display name. Vendor CLIs that launch
   * servers themselves read this; harness adapters reach MCP through `extraTool`.
   */
  mcpServers?: () => Record<string, McpServerLaunch>;
  /**
   * Post-write diagnostics for the harness `edit` and `write` tools. Optional: an
   * adapter without one returns the plain tool result, and a port that returns null
   * or throws never turns a successful write into a failure.
   */
  diagnostics?: DiagnosticsPort;
  /**
   * Runs one harness tool command on the remote machine of the turn's project. Built
   * once by the server next to the other deps; the harness tools route through it only
   * when `ctx.remote` is set.
   */
  remoteExec?: RemoteMachinePort;
}

/**
 * Formats the diagnostics for one file after an edit or write. Returns the complete
 * block (starting with `diagnostics: `) or null when the language is not served or
 * the feature is off. Resolves inside its own wait budget and never throws.
 */
export type DiagnosticsPort = (input: {
  /** The turn cwd, which is the worktree the language server belongs to. */
  cwd: string;
  /** Absolute path of the file that was just written. */
  path: string;
  /** The text now on disk. */
  text: string;
}) => Promise<string | null>;

/** Server-owned harness tools: the adapter only shapes the schema and permission. */
export type ExtraToolName =
  | 'mcp'
  | 'memory'
  | 'config'
  | 'todo'
  | 'skill'
  | 'web_fetch'
  | 'diagnostics'
  | 'web_search'
  | 'browser';

/**
 * What a server-owned tool returns. A failure is a result the model reads, not a
 * thrown error: `isError` reaches the provider as a failed tool result. `retryable`
 * is set only for a transient failure (a spawn, a timeout, a dropped transport), so
 * the harness can try again; a validation error the model can fix stays false.
 */
export interface ExtraToolResult {
  output: string;
  isError: boolean;
  retryable?: boolean;
  /**
   * Images this tool produced, carried to the model in the same turn only. A screenshot
   * of a signed-in page is as sensitive as a secret: never persisted, never logged.
   */
  images?: ToolResultImage[];
}

export type ExtraToolRunner = (
  name: ExtraToolName,
  args: Record<string, unknown>,
  ctx: { cwd: string; threadId?: string },
) => Promise<ExtraToolResult>;

export interface SubagentToolRequest {
  /** Absolute worktree of the parent turn. */
  cwd: string;
  /** The parent thread when the harness knows it; preferred over the worktree lookup. */
  threadId?: string;
  type: SubagentType;
  task: string;
  model?: string;
  /** quick, normal or thorough; the prompt states it and the row keeps it. */
  depth?: SubagentDepth;
}

export type SubagentControlAction =
  | 'status'
  | 'wait'
  | 'message'
  | 'stop'
  | 'inbox'
  | 'report'
  | 'ask'
  | 'answer'
  | 'close'
  | 'read';

export interface SubagentControlRequest {
  action: SubagentControlAction;
  cwd: string;
  threadId?: string;
  /** Child id for message, stop, close and read; optional filter for status and wait. */
  id?: string;
  text?: string;
  /** True when this message sends reviewer findings back as a rework round. */
  rework?: boolean;
  timeoutSeconds?: number;
  /** The open question `answer` replies to. */
  questionId?: string;
  /** The last message id `read` returned; the next page starts after it. */
  cursor?: string;
  /** The parent turn's signal, so an interrupted parent stops waiting at once. */
  signal?: AbortSignal;
}

export interface SubagentToolResult {
  childId: string;
  status: string;
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  label: string;
  config: Record<string, unknown>;
  secret: string | null;
}

export interface ModelInfo {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  isDefault?: boolean;
}

export class AdapterUnavailableError extends Error {
  readonly code = 'provider-unavailable';
  readonly providerId: string;
  readonly hint: string;

  constructor(providerId: string, hint: string, options?: ErrorOptions) {
    super(`provider ${providerId} is unavailable`, options);
    this.name = 'AdapterUnavailableError';
    this.providerId = providerId;
    this.hint = hint;
  }
}

/** One ref from the last browser snapshot, with the flags that make it risky. */
export interface BrowserRefEntry {
  ref: number;
  role: string;
  name: string;
  submit: boolean;
  password: boolean;
  form: boolean;
  /** The exact backend node the snapshot named, so an action can re-resolve identity. */
  backendId?: number;
  /** The frame the snapshot node lived in, when the protocol reported one. */
  frameId?: string;
  /** True when the snapshot could not read DOM risk flags and graded every ref risky. */
  unclassified?: boolean;
}

/**
 * The last browser snapshot's refs, shared by the server bridge (which fills it) and
 * the synchronous tool classifier (which reads it). The app has one browser page, so
 * the most recent snapshot describes the page every call acts on. A ref that is absent
 * is treated as risky by the classifier: fail closed without an async round trip.
 */
const browserRefEntries = new Map<number, BrowserRefEntry>();

export const browserRefRegistry = {
  remember(entries: readonly BrowserRefEntry[]): void {
    browserRefEntries.clear();
    for (const entry of entries) browserRefEntries.set(entry.ref, entry);
  },
  /** The stored snapshot entry for one ref, so execution can revalidate identity and risk. */
  entry(ref: number): BrowserRefEntry | undefined {
    const found = browserRefEntries.get(ref);
    return found === undefined ? undefined : { ...found };
  },
  risk(ref: number): 'safe' | 'risky' | 'unknown' {
    const entry = browserRefEntries.get(ref);
    if (entry === undefined) return 'unknown';
    return entry.submit || entry.password || entry.form ? 'risky' : 'safe';
  },
  reset(): void {
    browserRefEntries.clear();
  },
};
