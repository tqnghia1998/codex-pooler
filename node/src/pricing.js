import {
  OPENAI_PRICE_ROWS,
  OPENAI_PRICING_EFFECTIVE_AT,
  OPENAI_PRICING_GENERATED_AT,
  OPENAI_PRICING_VERSION
} from './openai-pricing-snapshot.js';
import { COMPASS_DEEPSEEK_MODELS } from './domain.js';

// Compass Tencent TokenHub USD per 1M tokens, including documented discounts.
// Cache writes are charged at the regular input rate.
const COMPASS_DEEPSEEK_PRICES = COMPASS_DEEPSEEK_MODELS.map((model) => ({
  ...price(model, [0.096, 0.00192, 0.096, 0.384], 'compass-tokenhub-2026-12-17', 'standard', '2026-12-17T00:00:00Z'),
  beijingPeakRates: { input: 0.048, cachedInput: 0.00096, cacheWrite: 0.048, output: 0.192 }
}));

// OpenAI bills a separate long-context bucket once input exceeds this many tokens.
const LONG_CONTEXT_INPUT_TOKEN_THRESHOLD = 272_000;

const OPENAI_PRICES = OPENAI_PRICE_ROWS.map(({ model, input, cachedInput, cacheWrite, output, tier, bucket, contextRule, cacheWriteRates, effectiveAt, effectiveUntil }) => ({
  ...price(model, [input, cachedInput, cacheWrite, output], OPENAI_PRICING_VERSION, tier, effectiveAt ?? OPENAI_PRICING_EFFECTIVE_AT, bucket, contextRule, OPENAI_PRICING_GENERATED_AT),
  ...(effectiveUntil ? { effectiveUntil } : {}),
  ...(cacheWriteRates ? { cacheWriteRates } : {})
}));

const HAIKU_5_5_CONTEXT_RULE = { status: 'known', longContextInputTokensGt: 100_000 };

const ANTHROPIC_PRICES = [
  ['claude-fable-5-1', 10, 50, 12.5, 0.25],
  ['claude-opus-5-5', 4, 20, 5, 0.2], ['claude-opus-5', 5, 25, 6.25, 0.5], ['claude-opus-4-8', 5, 25, 6.25, 0.5], ['claude-opus-4-7', 5, 25, 6.25, 0.5], ['claude-opus-4-6', 5, 25, 6.25, 0.5], ['claude-opus-4-5', 5, 25, 6.25, 0.5],
  ['claude-opus-4-1', 15, 75, 18.75, 1.5], ['claude-opus-4', 15, 75, 18.75, 1.5],
  ['claude-sonnet-4-6', 3, 15, 3.75, 0.3], ['claude-sonnet-4-5', 3, 15, 3.75, 0.3], ['claude-sonnet-4', 3, 15, 3.75, 0.3],
  ['claude-haiku-4-5', 1, 5, 1.25, 0.1], ['claude-haiku-3-5', 0.8, 4, 1, 0.08],
  ['claude-3-7-sonnet', 3, 15, 3.75, 0.3], ['claude-3-5-sonnet', 3, 15, 3.75, 0.3], ['claude-3-opus', 15, 75, 18.75, 1.5], ['claude-3-sonnet', 3, 15, null, null]
].map(([model, input, output, cacheWrite, cachedInput]) => price(model, [input, cachedInput, cacheWrite, output], 'anthropic-list-2026-05-27'));

// Anthropic bills 5-minute cache writes at the listed rate and 1-hour writes at twice the input rate.
const PRICES = withClaudeCacheWriteRates([
  ...OPENAI_PRICES,
  ...ANTHROPIC_PRICES,
  ...COMPASS_DEEPSEEK_PRICES,
  price('claude-fable-5-2', [8, 0.2, 10, 40], 'anthropic-list-2026-12-27', 'standard', '2026-12-27T00:00:00Z'),
  price('claude-opus-5-6', [4, 0.2, 5, 20], 'anthropic-list-2026-12-27', 'standard', '2026-12-27T00:00:00Z'),
  price('claude-sonnet-5-6', [2, 0.1, 2.5, 10], 'anthropic-list-2026-12-27', 'standard', '2026-12-27T00:00:00Z'),
  price('claude-sonnet-5-5', [2, 0.2, 2.5, 10], 'anthropic-list-2026-09-28', 'standard', '2026-09-28T00:00:00Z'),
  price('claude-sonnet-5', [2, 0.2, 2.5, 10], 'anthropic-list-2026-05-27-intro', 'standard', '2026-01-01T00:00:00Z'),
  price('claude-sonnet-5', [3, 0.3, 3.75, 15], 'anthropic-list-2026-05-27-standard', 'standard', '2026-09-01T00:00:00Z'),
  // Haiku 5.5 bills prompts over 100K input tokens at its long-context rates.
  price('claude-haiku-5-5', [0.1, 0.01, 0.125, 0.5], 'anthropic-list-2026-10-06', 'standard', '2026-01-01T00:00:00Z', 'default', HAIKU_5_5_CONTEXT_RULE),
  price('claude-haiku-5-5', [0.5, 0.05, 0.625, 2.5], 'anthropic-list-2026-10-06', 'standard', '2026-01-01T00:00:00Z', 'long_context', HAIKU_5_5_CONTEXT_RULE)
]);

function withClaudeCacheWriteRates(rows) {
  return rows.map((row) => row.model.startsWith('claude-') && row.cacheWrite !== null
    ? { ...row, cacheWriteRates: { '5m': row.cacheWrite, '1h': row.input * 2 } }
    : row);
}

function price(model, [input, cachedInput, cacheWrite, output], priceVersion, tier = 'standard', effectiveAt = '2026-01-01T00:00:00Z', bucket = 'default', contextRule = { status: 'uniform' }, capturedAt = effectiveAt) {
  return { model, input, cachedInput, cacheWrite, output, priceVersion, tier, effectiveAt, capturedAt, bucket, contextRule };
}

export function extractUsage(body) {
  const usage = usageObject(body) || {};
  const input = integer(first(usage, ['input_tokens'], ['prompt_tokens']));
  const output = integer(first(usage, ['output_tokens'], ['completion_tokens']));
  const cached = integer(first(usage, ['cached_input_tokens'], ['cache_read_input_tokens'], ['input_tokens_details', 'cached_tokens'], ['prompt_tokens_details', 'cached_tokens']));
  const cacheWrite = integer(first(usage, ['cache_write_tokens'], ['cache_creation_input_tokens'], ['input_tokens_details', 'cache_write_tokens'], ['prompt_tokens_details', 'cache_write_tokens']));
  const cacheWrite1h = integer(usage.cache_creation?.ephemeral_1h_input_tokens);
  const reasoning = integer(first(usage, ['output_tokens_details', 'reasoning_tokens'], ['reasoning_tokens']));
  const total = integer(usage.total_tokens);
  // Compass may report the price beside usage rather than inside it.
  const cost = upstreamCostMicros(usage) ?? upstreamCostMicros(body?.response) ?? upstreamCostMicros(body?.message) ?? upstreamCostMicros(body);
  const reportedCost = cost === undefined ? null : { upstreamCostMicros: cost };
  if ([input, output, cached, cacheWrite, reasoning, total].some((value) => value === false)) return reportedCost;
  if ([input, output, cached, cacheWrite].every((value) => value === undefined) && cost === undefined) return null;
  const anthropic = Object.hasOwn(usage, 'cache_read_input_tokens') || Object.hasOwn(usage, 'cache_creation_input_tokens');
  const inputTokens = input === undefined ? undefined : input + (anthropic ? (cached || 0) + (cacheWrite || 0) : 0);
  if (inputTokens !== undefined && (cached || 0) + (cacheWrite || 0) > inputTokens) return reportedCost;
  // The served model is what gets billed, so it has to survive stream merging: the usage object is all settlement sees.
  const model = string(body?.model ?? body?.response?.model ?? body?.message?.model);
  return {
    ...(model === null ? {} : { model }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    // The TTL split is optional detail; a malformed one still prices every write at the 5m rate.
    ...(cacheWrite1h === undefined || cacheWrite1h === false ? {} : { cacheWrite1hTokens: cacheWrite1h }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    ...(total === undefined ? {} : { totalTokens: total }),
    serviceTier: string(body?.service_tier ?? body?.response?.service_tier ?? usage.service_tier),
    ...(cost === undefined ? {} : { upstreamCostMicros: cost })
  };
}

export function mergeUsage(previous, next) {
  if (!previous) return next;
  if (!next) return previous;
  return {
    ...previous,
    ...next,
    cachedInputTokens: next.cachedInputTokens ?? previous.cachedInputTokens ?? 0,
    cacheWriteTokens: next.cacheWriteTokens ?? previous.cacheWriteTokens ?? 0,
    serviceTier: next.serviceTier ?? previous.serviceTier ?? null
  };
}

export function priceUsage(models, usage, startedAt = new Date().toISOString(), requestedTier = null, { cacheWriteTtl = '30m' } = {}) {
  if (!completeUsage(usage)) return null;
  const timestamp = Date.parse(startedAt);
  if (!Number.isFinite(timestamp)) return null;
  const reportedTier = string(usage.serviceTier)?.toLowerCase();
  const requested = canonicalTier(requestedTier);
  const tier = reportedTier === 'default' && (requested === 'priority' || requested === 'ultrafast')
    ? requested
    : canonicalTier(reportedTier || requestedTier);
  const snapshot = resolvePrice(models, tier, timestamp, usage.inputTokens);
  if (!snapshot) return null;
  const cached = Math.min(usage.cachedInputTokens || 0, usage.inputTokens);
  const cacheWrite = usage.cacheWriteTokens || 0;
  // OpenAI prices writes only per TTL; an unpriced write would let the request escape the spending cap.
  const cacheWriteRate = snapshot.cacheWrite ?? snapshot.cacheWriteRates?.[cacheWriteTtl] ?? null;
  if (cacheWrite > 0 && cacheWriteRate === null) return null;
  const cacheWrite1h = Math.min(usage.cacheWrite1hTokens || 0, cacheWrite);
  const cacheWrite1hRate = snapshot.cacheWriteRates?.['1h'] ?? cacheWriteRate;
  if (cached > 0 && snapshot.cachedInput == null) return null;
  const standardInput = Math.max(usage.inputTokens - cached - cacheWrite, 0);
  const cost = standardInput * snapshot.input + cached * (snapshot.cachedInput ?? 0) + (cacheWrite - cacheWrite1h) * (cacheWriteRate || 0) + cacheWrite1h * (cacheWrite1hRate || 0) + usage.outputTokens * snapshot.output;
  const settledCostMicros = Math.round(cost);
  if (!Number.isSafeInteger(settledCostMicros) || settledCostMicros < 0) return null;
  return { settledCostMicros, costSource: 'pricing_snapshot', model: snapshot.model, priceVersion: snapshot.priceVersion };
}

// Usage reports cache writes in aggregate, so a request that asked for any 12h
// breakpoint settles every write at the 12h rate: exact or an upper bound.
export function requestCacheWriteTtl(payload) {
  const pending = [payload?.input, payload?.messages];
  for (let visited = 0; pending.length && visited < 10_000; visited += 1) {
    const value = pending.pop();
    if (Array.isArray(value)) pending.push(...value);
    else if (value && typeof value === 'object') {
      if (value.prompt_cache_breakpoint?.ttl === '12h') return '12h';
      if (Array.isArray(value.content)) pending.push(value.content);
    }
  }
  return '30m';
}

// Whether any tier of this model has a snapshot price; usage of other models settles nothing.
export function isPricedModel(model, at = Date.now()) {
  const name = string(model)?.toLowerCase();
  return Boolean(name && resolvePrice(name, 'standard', at, 0));
}

export function cheapestPricedModel(models, startedAt = new Date().toISOString()) {
  const timestamp = Date.parse(startedAt);
  const candidates = [...new Set((Array.isArray(models) ? models : [models])
    .map((model) => string(model)?.toLowerCase())
    .filter(Boolean))];
  if (!Number.isFinite(timestamp) || !candidates.length) return candidates[0] || null;
  let selected = null;
  for (const model of candidates) {
    const snapshot = resolvePrice(model, 'standard', timestamp, 0);
    if (!snapshot) continue;
    const score = snapshot.input + snapshot.output;
    if (!selected || score < selected.score) selected = { model, score };
  }
  return selected?.model || candidates[0];
}

function usageObject(body) {
  const usage = body?.usage || body?.message?.usage || body?.response?.usage;
  return usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null;
}

// totalTokens is reporting only: providers disagree on whether it counts cache tokens, and a mismatch there
// must not discard priced input/output tokens, which would let the request escape the spending cap.
export function completeUsage(usage) {
  return usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0 && (usage.cachedInputTokens || 0) + (usage.cacheWriteTokens || 0) <= usage.inputTokens;
}

// A provider-reported cost is authoritative even when tokens are omitted.
export function hasMeasuredUsage(usage) {
  return completeUsage(usage) || Number.isSafeInteger(usage?.upstreamCostMicros) && usage.upstreamCostMicros >= 0;
}

export function resolvePrice(models, tier, timestamp, inputTokens, prices = PRICES) {
  const candidates = modelCandidates(Array.isArray(models) ? models : [models]);
  for (const candidate of candidates) {
    const dated = prices.filter((snapshot) => snapshot.model === candidate
      && Date.parse(snapshot.effectiveAt) <= timestamp
      && (snapshot.effectiveUntil === undefined || timestamp < Date.parse(snapshot.effectiveUntil)));
    const tierPrices = preferred(dated, 'tier', tier, tier === 'ultrafast' ? tier : 'standard');
    if (!tierPrices.length) continue;
    // Select one generation before selecting its physical bucket. A missing or
    // unknown rule must not borrow a rate or cutoff from an older import.
    const anchor = tierPrices.reduce((latest, row) => !latest
      || Date.parse(row.effectiveAt) > Date.parse(latest.effectiveAt)
      || row.effectiveAt === latest.effectiveAt && Date.parse(row.capturedAt || row.effectiveAt) > Date.parse(latest.capturedAt || latest.effectiveAt)
      ? row : latest, null);
    const generation = tierPrices.filter((row) => row.priceVersion === anchor.priceVersion && row.effectiveAt === anchor.effectiveAt && row.capturedAt === anchor.capturedAt);
    const rule = anchor.contextRule;
    if (rule?.status === 'unknown' || rule?.status === 'invalid') return null;
    const bucket = rule?.status === 'uniform' ? 'default'
      : inputTokens > (rule?.longContextInputTokensGt ?? LONG_CONTEXT_INPUT_TOKEN_THRESHOLD) ? 'long_context' : 'default';
    const preferredBuckets = bucket === 'long_context'
      ? ['long_context', 'default']
      : ['default', 'short_context'];
    for (const physicalBucket of preferredBuckets) {
      const snapshot = generation.find((row) => row.bucket === physicalBucket);
      if (snapshot) {
        return snapshot.beijingPeakRates && compassPeakHours(timestamp) ? { ...snapshot, ...snapshot.beijingPeakRates } : snapshot;
      }
    }
  }
  return null;
}

function compassPeakHours(timestamp) {
  const beijing = new Date(timestamp + 8 * 60 * 60 * 1000);
  const day = beijing.getUTCDay();
  const hour = beijing.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

function preferred(snapshots, key, wanted, fallback) {
  const matching = snapshots.filter((snapshot) => snapshot[key] === wanted);
  return matching.length ? matching : snapshots.filter((snapshot) => snapshot[key] === fallback);
}

function modelCandidates(models) {
  const candidates = [];
  for (const value of models) {
    const model = string(value)?.toLowerCase();
    if (!model) continue;
    candidates.push(model);
    const parts = model.split('-').filter(Boolean);
    let arbitrary = 0;
    for (let index = parts.length - 1; index > 0; index -= 1) {
      if (!/^(?:v)?\d+(?:[._]\d+)*$/i.test(parts[index])) arbitrary += 1;
      if (arbitrary > 1) break;
      const prefix = parts.slice(0, index).join('-');
      if (!COMPASS_DEEPSEEK_MODELS.includes(prefix)) candidates.push(prefix);
    }
  }
  return [...new Set(candidates)];
}

// Provider-reported cost is upstream-controlled input: accept only plain non-negative decimal numbers.
// Compass names it per protocol: price_cost_usd (Anthropic), price_cost (OpenAI), priceCostUsd (Gemini).
export function upstreamCostMicros(usage) {
  for (const field of ['price_cost_usd', 'price_cost', 'priceCostUsd']) {
    if (usage?.[field] != null) return costMicros(usage[field]);
  }
  return undefined;
}

function costMicros(value) {
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) {
    const micros = Math.round(Number(value) * 1_000_000);
    return Number.isSafeInteger(micros) ? micros : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    const micros = Math.round(value * 1_000_000);
    return Number.isSafeInteger(micros) ? micros : undefined;
  }
  return undefined;
}

function first(object, ...paths) {
  for (const path of paths) {
    let value = object;
    for (const key of path) value = value?.[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

function integer(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : false;
}

function string(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function canonicalTier(value) {
  const tier = string(value)?.toLowerCase();
  if (tier === 'fast' || tier === 'priority') return 'priority';
  if (tier === 'flex') return 'flex';
  if (tier === 'ultrafast') return 'ultrafast';
  return 'standard';
}
