import type {
  AdapterDeps,
  AdapterEvent,
  ApprovalChoice,
  SteerInput,
  ToolResultImage,
  TurnContext,
  TurnToolOptions,
} from '@tuffcode/contracts';
import { TOOL_NAMES, SUBAGENT_TOOL_NAME, type ToolName } from '@tuffcode/prompt';
import { newId } from '@tuffcode/shared';
import {
  OpenAIRequestError,
  type ChatContentPart,
  type ChatMessage,
  type ChatStreamer,
  type OpenAIToolCall,
} from './client.js';
import { streamSse } from './sse.js';
import {
  approvalInputFor,
  classifyExtraTool,
  classifySubagentTool,
  classifyTool,
  executeTool,
  type PermissionDecision,
  type ToolExecResult,
  type ToolSessionState,
} from './tools.js';
import {
  isParallelSafeTool,
  isServerToolOffered,
  isToolDisabled,
  PARALLEL_TOOL_LIMIT,
  profileAllows,
  RepeatedToolCallGuard,
  resolveChildApproval,
  resolveToolOptions,
} from '../tool-policy.js';
import { isExtraToolName } from '../extra-tools.js';
import { redactToolInput } from '../redact.js';
import { executeWithRetry, raceInterrupt } from '../tool-retry.js';
import { RetryBudget } from '../retry.js';
import { StreamInterrupted } from '../stream.js';

const LF = String.fromCharCode(10);

/** The note a non-vision model gets instead of an image it cannot see. */
function skippedImageNotes(images: readonly ToolResultImage[]): string {
  return images
    .map(
      (image, index) =>
        `[Image skipped: ${image.name ?? `image ${index + 1}`} (${image.mediaType}); this model cannot receive images]`,
    )
    .join(LF);
}

/**
 * Tool message content. With vision the image rides along as an `image_url` part; without
 * it the model gets a text note, so it is never told it saw something it did not.
 */
function toolMessageContent(
  result: ToolExecResult,
  vision: boolean,
): string | ChatContentPart[] {
  const images = result.images ?? [];
  if (images.length === 0) return result.output;
  if (!vision) return `${result.output}${LF}${LF}${skippedImageNotes(images)}`;
  const parts: ChatContentPart[] = [{ type: 'text', text: result.output }];
  for (const image of images) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${image.mediaType};base64,${image.data}` },
    });
  }
  return parts;
}

/**
 * Images are turn-only: once the turn settles, an image-bearing tool message keeps only
 * its text, so a later request never resends a screenshot, even on a non-vision turn.
 */
function stripToolImages(messages: ChatMessage[]): void {
  for (const message of messages) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    message.content = message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '')
      .join(LF);
  }
}

export interface RunTurnOptions {
  ctx: TurnContext;
  client: ChatStreamer;
  messages: ChatMessage[];
  state: ToolSessionState;
  deps: AdapterDeps;
  signal: AbortSignal;
  requestApproval: (approvalId: string) => Promise<ApprovalChoice>;
  /**
   * Messages the user added while this turn was streaming. Called at the top of every
   * step after the first, so a steer lands after the previous tool results and before
   * the next request.
   */
  drainSteers?: () => SteerInput[];
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface ToolCallDelta {
  index: number;
  id: string;
  name: string;
  arguments: string;
}

function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'))
  );
}

function parseToolArguments(json: string): {
  args: Record<string, unknown> | null;
  parseError: string | null;
} {
  try {
    const parsed: unknown = json.length === 0 ? {} : JSON.parse(json);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown>, parseError: null };
    }
    return { args: null, parseError: 'tool arguments must be a JSON object' };
  } catch (error) {
    return { args: null, parseError: 'invalid tool arguments: ' + errorMessage(error) };
  }
}

function parseToolCallDelta(value: unknown, fallbackIndex: number): ToolCallDelta {
  if (typeof value !== 'object' || value === null) {
    return { index: fallbackIndex, id: '', name: '', arguments: '' };
  }
  const record = value as Record<string, unknown>;
  const index = typeof record.index === 'number' ? record.index : fallbackIndex;
  const id = typeof record.id === 'string' ? record.id : '';
  let name = '';
  let args = '';
  const fn = record.function;
  if (typeof fn === 'object' && fn !== null) {
    const fnRecord = fn as Record<string, unknown>;
    if (typeof fnRecord.name === 'string') name = fnRecord.name;
    if (typeof fnRecord.arguments === 'string') args = fnRecord.arguments;
  }
  return { index, id, name, arguments: args };
}

function accumulateCall(calls: Map<number, ToolCallAccumulator>, delta: ToolCallDelta): void {
  const existing = calls.get(delta.index) ?? { id: '', name: '', arguments: '' };
  if (delta.id.length > 0) existing.id = delta.id;
  if (delta.name.length > 0) {
    if (existing.name.length === 0) existing.name = delta.name;
    else if (existing.name !== delta.name) existing.name += delta.name;
  }
  existing.arguments += delta.arguments;
  calls.set(delta.index, existing);
}

function requestMessages(ctx: TurnContext, messages: ChatMessage[]): ChatMessage[] {
  const system = [ctx.systemPrompt.trim(), ctx.brainSlice.trim()]
    .filter((part) => part.length > 0)
    .join(LF + LF);
  return system.length > 0 ? [{ role: 'system', content: system }, ...messages] : [...messages];
}

interface ChunkDelta {
  content: string;
  reasoning: string;
  toolCalls: unknown[];
  finishReason: string | null;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  cachedInputTokens: number | undefined;
  reasoningOutputTokens: number | undefined;
}

function parseChunk(value: unknown): ChunkDelta | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let reasoningOutputTokens: number | undefined;
  const usage = record.usage;
  if (typeof usage === 'object' && usage !== null) {
    const usageRecord = usage as Record<string, unknown>;
    if (typeof usageRecord.prompt_tokens === 'number') inputTokens = usageRecord.prompt_tokens;
    if (typeof usageRecord.completion_tokens === 'number') {
      outputTokens = usageRecord.completion_tokens;
    }
    // The provider reports the cache and reasoning figures the plain counts fold
    // into; dropping them would persist a thread whose cache hits never show.
    const promptDetails = usageRecord.prompt_tokens_details;
    if (typeof promptDetails === 'object' && promptDetails !== null) {
      const details = promptDetails as Record<string, unknown>;
      if (typeof details.cached_tokens === 'number') cachedInputTokens = details.cached_tokens;
    }
    const completionDetails = usageRecord.completion_tokens_details;
    if (typeof completionDetails === 'object' && completionDetails !== null) {
      const details = completionDetails as Record<string, unknown>;
      if (typeof details.reasoning_tokens === 'number') {
        reasoningOutputTokens = details.reasoning_tokens;
        // completion_tokens already includes the reasoning breakdown, so the output
        // count reports the two as disjoint and the additive consumers (the pricing
        // estimate and the UI total) charge it once.
        if (outputTokens !== undefined) {
          outputTokens = Math.max(0, outputTokens - details.reasoning_tokens);
        }
      }
    }
  }
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return {
      content: '',
      reasoning: '',
      toolCalls: [],
      finishReason: null,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      reasoningOutputTokens,
    };
  }
  const choice = choices[0];
  if (typeof choice !== 'object' || choice === null) return null;
  const choiceRecord = choice as Record<string, unknown>;
  const finishReason =
    typeof choiceRecord.finish_reason === 'string' ? choiceRecord.finish_reason : null;
  const delta = choiceRecord.delta;
  if (typeof delta !== 'object' || delta === null) {
    return {
      content: '',
      reasoning: '',
      toolCalls: [],
      finishReason,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      reasoningOutputTokens,
    };
  }
  const deltaRecord = delta as Record<string, unknown>;
  const content = typeof deltaRecord.content === 'string' ? deltaRecord.content : '';
  const reasoning =
    typeof deltaRecord.reasoning_content === 'string'
      ? deltaRecord.reasoning_content
      : typeof deltaRecord.reasoning === 'string'
        ? deltaRecord.reasoning
        : '';
  const toolCalls = Array.isArray(deltaRecord.tool_calls) ? deltaRecord.tool_calls : [];
  return {
    content,
    reasoning,
    toolCalls,
    finishReason,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningOutputTokens,
  };
}

interface CallPlan {
  args: Record<string, unknown> | null;
  parseError: string | null;
  /** Set when the call cannot run at all; the call is answered without executing. */
  result: ToolExecResult | null;
  decision: PermissionDecision | null;
}

/**
 * Decides what a call does before any of the step's calls start: answer with an error,
 * ask the user, or run. Kept separate from execution so a whole assistant step can be
 * judged before any of it is started, which is what makes the parallel decision safe.
 */
function planToolCall(
  name: string,
  args: Record<string, unknown> | null,
  parseError: string | null,
  ctx: TurnContext,
  toolOptions: TurnToolOptions,
): CallPlan {
  if (parseError !== null) {
    return { args, parseError, result: { output: parseError, isError: true }, decision: null };
  }
  if (!isServerToolOffered(name, toolOptions)) {
    return {
      args,
      parseError,
      result: { output: 'tool "' + name + '" is not available in this turn', isError: true },
      decision: null,
    };
  }
  // A child's profile is the outer boundary, but it is not the whole ladder: a
  // profile-allowed call still follows the permission mode, so read-only refuses
  // whatever the profile says and a profile-forbidden call refuses in every mode.
  if (ctx.toolProfile !== undefined) {
    const verdict = profileAllows(name, args ?? {}, ctx.toolProfile, ctx.cwd);
    if (!verdict.allowed) {
      return {
        args,
        parseError,
        result: { output: verdict.reason, isError: true },
        decision: null,
      };
    }
  }
  let decision: PermissionDecision;
  if (name === SUBAGENT_TOOL_NAME) {
    decision = classifySubagentTool(ctx.permissionMode, args ?? {});
  } else if (isExtraToolName(name)) {
    decision = classifyExtraTool(name, args ?? {}, ctx.permissionMode);
  } else if (!isToolName(name)) {
    return {
      args,
      parseError,
      result: { output: 'unknown tool: ' + name, isError: true },
      decision: null,
    };
  } else if (isToolDisabled(name, ctx.toolAllowlist)) {
    return {
      args,
      parseError,
      result: { output: 'tool "' + name + '" is disabled in settings', isError: true },
      decision: null,
    };
  } else {
    decision = classifyTool(name, args ?? {}, ctx.permissionMode, ctx.remote?.platform ?? process.platform);
  }
  if (decision === 'deny') {
    return {
      args,
      parseError,
      result: { output: 'tool is not allowed in ' + ctx.permissionMode + ' mode', isError: true },
      decision,
    };
  }
  // A child turn has no approval surface. Resolve an approval from the parent's
  // mode: accept-edits and full-auto already grant it, ask fails closed with a name.
  if (ctx.toolProfile !== undefined) {
    const resolved = resolveChildApproval(decision, ctx.permissionMode, name);
    decision = resolved.decision;
    if (decision === 'deny') {
      return {
        args,
        parseError,
        result: {
          output: resolved.reason ?? 'tool is not allowed in ' + ctx.permissionMode + ' mode',
          isError: true,
        },
        decision,
      };
    }
  }
  return { args, parseError, result: null, decision };
}

export async function* runTurn(options: RunTurnOptions): AsyncIterable<AdapterEvent> {
  const { ctx, client, messages, state, deps, signal } = options;
  const turnId = ctx.turnId;
  const toolOptions = resolveToolOptions(ctx, deps);
  const repeatGuard = new RepeatedToolCallGuard();
  const retryBudget = ctx.retryBudget ?? new RetryBudget();
  /** A request is replayed only while nothing it asked for has run. */
  let toolsExecuted = false;
  let reason: 'complete' | 'interrupted' | 'error' = 'complete';

  try {
    for (let iteration = 0; ; iteration += 1) {
      if (signal.aborted) {
        reason = 'interrupted';
        break;
      }
      // A steer joins after the previous step's tool results and before this request.
      // Iteration 0 is skipped because the turn's own prompt is already the last user
      // message there, and a steer sent that early belongs to the same request.
      if (iteration > 0) {
        for (const steer of options.drainSteers?.() ?? []) {
          messages.push({ role: 'user', content: steer.text });
        }
      }

      let textParts: string[] = [];
      let calls = new Map<number, ToolCallAccumulator>();
      let finishReason: string | null = null;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let cachedInputTokens: number | undefined;
      let reasoningOutputTokens: number | undefined;

      let streamAttempt = 1;

      for (;;) {
        let stream: ReadableStream<Uint8Array>;
        try {
          stream = await client.stream(
            {
              model: ctx.model,
              messages: requestMessages(ctx, messages),
              ...(ctx.maxOutputTokens !== undefined ? { maxTokens: ctx.maxOutputTokens } : {}),
              ...(ctx.toolAllowlist !== undefined ? { toolAllowlist: ctx.toolAllowlist } : {}),
              toolOptions,
              ...(ctx.toolProfile !== undefined ? { toolProfile: ctx.toolProfile } : {}),
              ...(ctx.reasoningEffort !== undefined
                ? { reasoningEffort: ctx.reasoningEffort }
                : {}),
            },
            signal,
            retryBudget,
            { turnId: ctx.turnId, threadId: ctx.threadId, requestKind: 'turn' },
          );
        } catch (error) {
          if (signal.aborted || isAbortError(error)) {
            reason = 'interrupted';
            break;
          }
          const retryable = error instanceof OpenAIRequestError ? error.retryable : true;
          yield { type: 'error', message: 'openai: ' + errorMessage(error), retryable };
          reason = 'error';
          break;
        }

        // A replay starts from a clean slate: the failed attempt never reached the
        // assistant message or executed a tool, so only its partial deltas are lost.
        textParts = [];
        calls = new Map();
        finishReason = null;
        inputTokens = undefined;
        outputTokens = undefined;
        cachedInputTokens = undefined;
        reasoningOutputTokens = undefined;

        try {
          for await (const raw of streamSse(stream, { signal, logger: deps.logger })) {
            if (signal.aborted) break;
            const chunk = parseChunk(raw);
            if (chunk === null) continue;
            if (chunk.inputTokens !== undefined) inputTokens = chunk.inputTokens;
            if (chunk.outputTokens !== undefined) outputTokens = chunk.outputTokens;
            if (chunk.cachedInputTokens !== undefined) {
              cachedInputTokens = chunk.cachedInputTokens;
            }
            if (chunk.reasoningOutputTokens !== undefined) {
              reasoningOutputTokens = chunk.reasoningOutputTokens;
            }
            if (chunk.content.length > 0) {
              textParts.push(chunk.content);
              yield { type: 'text.delta', turnId, text: chunk.content };
            }
            if (chunk.reasoning.length > 0) {
              yield { type: 'reasoning.delta', turnId, text: chunk.reasoning };
            }
            for (const rawCall of chunk.toolCalls) {
              accumulateCall(calls, parseToolCallDelta(rawCall, calls.size));
            }
            if (chunk.finishReason !== null) finishReason = chunk.finishReason;
          }
        } catch (error) {
          if (signal.aborted || isAbortError(error)) {
            reason = 'interrupted';
            break;
          }
          if (error instanceof StreamInterrupted && !toolsExecuted) {
            streamAttempt += 1;
            // A restart is another attempt of the same request, not a fresh one:
            // the first `minAttempts - 1` restarts use its floor, later ones spend
            // from the turn's shared pool.
            const allowed =
              streamAttempt <= retryBudget.maxAttempts &&
              (streamAttempt <= retryBudget.minAttempts || retryBudget.spendExtra());
            if (allowed) {
              deps.logger.warn('openai stream interrupted, restarting', {
                turnId,
                attempt: streamAttempt,
                reason: errorMessage(error),
              });
              // The retry re-streams the whole reply; drop the prefix this attempt
              // already showed so the transcript holds one answer, not two.
              yield { type: 'text.reset', turnId };
              yield {
                type: 'notice',
                message:
                  'openai: the stream ended before finish_reason, so the request is being retried',
                tone: 'warning',
              };
              continue;
            }
          }
          yield { type: 'error', message: 'openai: ' + errorMessage(error), retryable: true };
          reason = 'error';
          break;
        }
        break;
      }

      if (reason !== 'complete') break;

      if (signal.aborted) {
        reason = 'interrupted';
        break;
      }

      if (inputTokens !== undefined || outputTokens !== undefined) {
        yield {
          type: 'usage',
          turnId,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
        };
      }
      if (finishReason !== null) {
        deps.logger.debug('openai stream finished', { turnId, finishReason });
      }

      const ordered = [...calls.entries()]
        .toSorted((left, right) => left[0] - right[0])
        .map(([, call]) => call);

      if (ordered.length === 0) {
        messages.push({ role: 'assistant', content: textParts.join('') });
        // A reply cut by the output cap is a failed turn, not a finished one: the model
        // never chose to stop, so the user must see why the answer ends mid-thought.
        if (finishReason === 'length') {
          yield {
            type: 'error',
            message: 'openai: the reply hit the output token limit and was cut off',
            retryable: false,
          };
          reason = 'error';
        }
        break;
      }

      const parsedArguments = ordered.map((call) => parseToolArguments(call.arguments));
      const repeated = repeatGuard.observe(
        textParts.join(''),
        ordered.map((call, index) => ({
          name: call.name,
          args: parsedArguments[index]?.args ?? call.arguments,
        })),
      );
      if (repeated) {
        yield { type: 'error', message: 'openai: repeated identical tool call', retryable: false };
        reason = 'error';
        break;
      }

      const assistantCalls: OpenAIToolCall[] = ordered.map((call) => ({
        id: call.id.length > 0 ? call.id : newId('call'),
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }));
      messages.push({
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        tool_calls: assistantCalls,
      });

      const plans = assistantCalls.map((call, index) => {
        const { args, parseError } = parsedArguments[index] ?? { args: null, parseError: null };
        return planToolCall(call.function.name, args, parseError, ctx, toolOptions);
      });
      // The step overlaps only when every call is a read the ladder allows in every
      // mode. One approval, one write, or one unknown tool keeps the whole step serial.
      const parallel =
        !signal.aborted &&
        assistantCalls.length > 1 &&
        plans.every(
          (plan, index) =>
            plan.result === null &&
            plan.decision === 'allow' &&
            isParallelSafeTool(assistantCalls[index]?.function.name ?? '', plan.args),
        );

      if (parallel) {
        // Every call is announced in the model's order before any of them runs, so the
        // timeline never shows a later call starting before an earlier one.
        for (const [index, call] of assistantCalls.entries()) {
          yield {
            type: 'tool.started',
            turnId,
            toolCallId: call.id,
            name: call.function.name,
            input: redactToolInput(plans[index]?.args ?? call.function.arguments),
          };
        }
        const results = new Map<number, ToolExecResult>();
        const inFlight = new Map<number, Promise<{ index: number; result: ToolExecResult }>>();
        const start = (position: number): void => {
          const call = assistantCalls[position];
          if (call === undefined) return;
          // A rejection stays inside its own call: siblings keep running and the error
          // is reported for this call only.
          inFlight.set(
            position,
            raceInterrupt(
              executeWithRetry(
                call.function.name,
                () =>
                  executeTool(
                    call.function.name,
                    plans[position]?.args ?? {},
                    ctx,
                    state,
                    deps,
                    deps.extraTool,
                  ),
                { signal },
              ),
              signal,
            ).then(
              (result) => ({ index: position, result }),
              (error: unknown) => ({
                index: position,
                result: { output: errorMessage(error), isError: true },
              }),
            ),
          );
        };
        let nextCall = 0;
        while (nextCall < assistantCalls.length && inFlight.size < PARALLEL_TOOL_LIMIT) {
          start(nextCall);
          nextCall += 1;
        }
        for (let completed = 0; completed < assistantCalls.length; completed += 1) {
          const done = await Promise.race(inFlight.values());
          inFlight.delete(done.index);
          results.set(done.index, done.result);
          yield {
            type: 'tool.finished',
            turnId,
            toolCallId: assistantCalls[done.index]?.id ?? '',
            output: done.result.output,
            isError: done.result.isError,
          };
          if (nextCall < assistantCalls.length) {
            start(nextCall);
            nextCall += 1;
          }
        }
        // The model reads results in the order it asked, not the order they finished.
        for (const [index, call] of assistantCalls.entries()) {
          const result = results.get(index) ?? { output: '[interrupted]', isError: true };
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolMessageContent(result, ctx.vision),
          });
        }
      } else {
        for (const [index, call] of assistantCalls.entries()) {
          const toolCallId = call.id;
          if (signal.aborted) {
            messages.push({ role: 'tool', tool_call_id: toolCallId, content: '[interrupted]' });
            continue;
          }

          const plan = plans[index];
          const name = call.function.name;
          yield {
            type: 'tool.started',
            turnId,
            toolCallId,
            name,
            input: redactToolInput(plan?.args ?? call.function.arguments),
          };

          let result = plan?.result ?? null;
          if (result === null && plan?.decision === 'approve') {
            const approvalId = newId('apr');
            const pending = options.requestApproval(approvalId);
            yield {
              type: 'approval.requested',
              turnId,
              approvalId,
              toolCallId,
              name,
              input: redactToolInput(approvalInputFor(name, plan.args, toolOptions)),
            };
            const choice = await pending;
            if (signal.aborted) {
              result = { output: '[interrupted]', isError: true };
            } else if (choice === 'deny') {
              result = { output: 'denied by user', isError: true };
            }
          }
          if (result === null) {
            result = await raceInterrupt(
              executeWithRetry(
                name,
                () => executeTool(name, plan?.args ?? {}, ctx, state, deps, deps.extraTool),
                { signal },
              ),
              signal,
            );
          }

          yield {
            type: 'tool.finished',
            turnId,
            toolCallId,
            output: result.output,
            isError: result.isError,
          };
          messages.push({
            role: 'tool',
            tool_call_id: toolCallId,
            content: toolMessageContent(result, ctx.vision),
          });
        }
      }

      // A step that ran tools must not be replayed: the request now carries their
      // results, and a second run would repeat side effects the user already saw.
      toolsExecuted = true;

      if (signal.aborted) {
        reason = 'interrupted';
        break;
      }
      deps.logger.debug('openai tool iteration', { turnId, iteration });
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      reason = 'interrupted';
    } else {
      deps.logger.warn('openai turn failed', { turnId });
      yield { type: 'error', message: 'openai: ' + errorMessage(error), retryable: false };
      reason = 'error';
    }
  }

  stripToolImages(messages);
  yield { type: 'turn.finished', turnId, reason };
}

/** Kept short: the summary is a fact sheet, not prose the model should imitate. */
export const COMPACTION_SYSTEM_PROMPT =
  'You compress conversation history for another model. Reply with a compact factual ' +
  'summary: decisions made, files and symbols touched, tool results that still matter, ' +
  'and any open questions. No preamble, no markdown headings.';

const MAX_TRANSCRIPT_CHARS = 60_000;

export interface CompactHistoryOptions {
  client: ChatStreamer;
  messages: ChatMessage[];
  model: string;
  deps: AdapterDeps;
  signal: AbortSignal;
}

/** Flattens a multimodal message to text, so a compaction summary never sees `[object Object]`. */
function contentText(content: ChatMessage['content']): string {
  if (content === null) return '';
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'text' ? (part.text ?? '') : '[image omitted from summary]'))
    .join(LF);
}

function renderTranscriptMessage(message: ChatMessage): string {
  const lines = [`[${message.role}] ${contentText(message.content)}`];
  if (message.tool_calls !== undefined && message.tool_calls.length > 0) {
    const calls = message.tool_calls
      .map((call) => `${call.function.name}(${call.function.arguments})`)
      .join('; ');
    lines.push(`tool calls: ${calls}`);
  }
  if (message.tool_call_id !== undefined) lines.push(`tool_call_id: ${message.tool_call_id}`);
  return lines.join(LF);
}

/**
 * Folds every message except the last two into one system message using the same
 * client. A tool result can only follow the assistant message that requested it, so
 * the keep window widens past leading `tool` rows instead of slicing a pair apart.
 */
export async function compactHistory(options: CompactHistoryOptions): Promise<{ removed: number }> {
  const { messages, deps } = options;
  if (messages.length <= 2 || options.model.trim().length === 0) return { removed: 0 };
  let start = messages.length - 2;
  while (start > 0 && messages[start]?.role === 'tool') start -= 1;
  if (start <= 0) return { removed: 0 };

  const older = messages.slice(0, start);
  const keep = messages.slice(start);
  let transcript = older.map(renderTranscriptMessage).join(LF + LF);
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript = '[earlier history omitted]' + LF + transcript.slice(-MAX_TRANSCRIPT_CHARS);
  }

  try {
    const stream = await options.client.stream(
      {
        model: options.model,
        messages: [
          { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
          { role: 'user', content: transcript },
        ],
        toolAllowlist: [],
      },
      options.signal,
      undefined,
      { requestKind: 'compaction' },
    );
    const parts: string[] = [];
    for await (const raw of streamSse(stream, { signal: options.signal, logger: deps.logger })) {
      const chunk = parseChunk(raw);
      if (chunk === null || chunk.content.length === 0) continue;
      parts.push(chunk.content);
    }
    const summary = parts.join('').trim();
    if (summary.length === 0) return { removed: 0 };
    messages.splice(
      0,
      messages.length,
      { role: 'system', content: `Summary of the earlier conversation:${LF}${summary}` },
      ...keep,
    );
    return { removed: older.length };
  } catch (error) {
    deps.logger.warn('openai compaction failed', { reason: errorMessage(error) });
    return { removed: 0 };
  }
}
