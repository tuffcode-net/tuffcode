import type { ProviderKind } from '@tuffcode/contracts';
import type { MetaIndex, ModelPrice } from '../providers/models-dev.js';

export type CostSource = 'reported' | 'estimated' | 'unknown';

/** The five token counts persisted per turn. Cache and reasoning are optional. */
export interface UsageCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
}

export interface CostEstimate {
  /** Null when the price is unknown. Never 0 for an unknown model. */
  usd: number | null;
  source: CostSource;
}

export interface CacheSavings {
  /** Null when the price is unknown. */
  usd: number | null;
  source: 'estimated' | 'unknown';
}

const PER_MILLION = 1_000_000;

/**
 * Exact id, then the bare id (the last path segment), then the bare id without a routing
 * tag such as `:free`. Returns null when no entry carries a price.
 */
export function resolvePrice(index: MetaIndex, modelId: string): ModelPrice | null {
  const exact = modelId.trim().toLowerCase();
  if (exact.length === 0) return null;
  const bare = exact.split('/').at(-1) ?? exact;
  const tagStripped = bare.replace(/:[^/:]+$/, '');
  for (const candidate of [exact, bare, tagStripped]) {
    if (candidate.length === 0) continue;
    const price = index[candidate]?.p;
    if (price !== undefined) return price;
  }
  return null;
}

/**
 * Estimates USD from the five counts. `inputTokens` is the total input including cache
 * reads for OpenAI and Codex, but Anthropic reports `input_tokens` excluding cache reads
 * and cache creations. The provider decides which shape applies: for `claude`/`anthropic`
 * the reported input is already the uncached part; for the inclusive shape the cached
 * part is subtracted (clamped at zero). Normalizing at the adapter boundary would remove
 * this branch; until then the provider is required so the assumption cannot be implicit.
 * A reported adapter cost wins and is returned as-is, never added to the estimate.
 * An unknown price yields `{ usd: null, source: 'unknown' }`, not zero.
 */
export function estimateCost(
  index: MetaIndex,
  modelId: string,
  usage: UsageCounts,
  provider: ProviderKind,
  reportedUsd?: number | null,
): CostEstimate {
  if (typeof reportedUsd === 'number' && Number.isFinite(reportedUsd) && reportedUsd >= 0) {
    return { usd: reportedUsd, source: 'reported' };
  }
  const price = resolvePrice(index, modelId);
  if (price === null) return { usd: null, source: 'unknown' };

  const excludesCache = provider === 'claude' || provider === 'anthropic';
  const cached = usage.cachedInputTokens ?? 0;
  const uncachedInput = excludesCache ? usage.inputTokens : Math.max(0, usage.inputTokens - cached);
  const output = usage.outputTokens + (usage.reasoningOutputTokens ?? 0);
  const usd =
    (uncachedInput * price.input +
      cached * price.cacheRead +
      (usage.cacheWriteInputTokens ?? 0) * price.cacheWrite +
      output * price.output) /
    PER_MILLION;
  return { usd, source: 'estimated' };
}

/**
 * USD saved by reading the cached input at the cache price instead of the full input
 * price. An unknown price yields null rather than a zero saving.
 */
export function cacheSavings(index: MetaIndex, modelId: string, usage: UsageCounts): CacheSavings {
  const price = resolvePrice(index, modelId);
  if (price === null) return { usd: null, source: 'unknown' };
  const cached = usage.cachedInputTokens ?? 0;
  const savedPerToken = Math.max(0, price.input - price.cacheRead);
  return { usd: (cached * savedPerToken) / PER_MILLION, source: 'estimated' };
}

export interface CacheRates {
  /** Cached input share of all input. Null when there is no cache data. */
  hitRate: number | null;
  /** Cache-write share of all input. Null when there is no cache data. */
  writeRate: number | null;
}

/**
 * Cache hit and write rates for one turn or a thread total. `excludesCache` follows the
 * same input semantics `estimateCost` documents above: Anthropic reports input already
 * excluding cache reads, the inclusive shape subtracts them. A zero denominator means no
 * cache data at all, which is null, never a zero rate. The caller also gates providers
 * that report one lump token count to null, since they have no cache data even when the
 * denominator is above zero.
 */
export function cacheRates(usage: UsageCounts, excludesCache: boolean): CacheRates {
  const cached = usage.cachedInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteInputTokens ?? 0;
  const uncached = excludesCache ? usage.inputTokens : Math.max(0, usage.inputTokens - cached);
  const denominator = uncached + cached + cacheWrite;
  if (denominator === 0) return { hitRate: null, writeRate: null };
  return { hitRate: cached / denominator, writeRate: cacheWrite / denominator };
}
