import { z } from 'zod';
import type { AiUsage } from './types.js';

/**
 * Usage, quota and cost settings (backlog P7-02, ADR-0062). Pure: no I/O, no clock. The API's
 * `AiGateway` enforces them; this module only defines the vocabulary, the env settings and the
 * integer cost arithmetic so the API and the worker read them the same way.
 */

/** Product features that may call AI. A new feature is a new key here (and in the DB CHECK). */
export const AI_FEATURES = [
  'coach_chat',
  'goal_breakdown',
  'weekly_plan',
  'review_summary',
] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

/** Outcome of one gateway run, as stored in `ai_usage_events.status`. */
export const AI_USAGE_STATUSES = [
  'reserved',
  'succeeded',
  'failed',
  'blocked_quota',
  'blocked_rate',
  'blocked_budget',
] as const;
export type AiUsageStatus = (typeof AI_USAGE_STATUSES)[number];

/** One micro-unit = 10⁻⁶ of the currency unit (1 USD = 1,000,000 micros). Integers only. */
export const MICROS_PER_UNIT = 1_000_000;

/** Price of one million tokens, in integer micro-units of `AI_COST_CURRENCY`. */
export interface AiModelPrice {
  readonly inputMicrosPerMTok: number;
  readonly outputMicrosPerMTok: number;
}

/**
 * Price table per provider and model (`*` = any model of that provider). Only the providers that
 * exist are listed: `none` never runs, and `fake` has a **nominal** price ($0.10 / $0.40 per
 * million tokens) so cost accounting and the budget cap are exercised end to end in development
 * and CI without spending anything. A real provider adds its row with the owner's decision
 * (ROADMAP #51); `AI_PRICE_*` env overrides cover price changes without a release.
 */
export const AI_PRICE_TABLE: Readonly<Record<string, Readonly<Record<string, AiModelPrice>>>> =
  Object.freeze({
    none: Object.freeze({ '*': { inputMicrosPerMTok: 0, outputMicrosPerMTok: 0 } }),
    fake: Object.freeze({ '*': { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 400_000 } }),
  });

/** Unknown provider/model: priced at zero but flagged, so the gap is visible in logs. */
export function priceFor(
  provider: string,
  model: string,
  table: typeof AI_PRICE_TABLE = AI_PRICE_TABLE,
  override?: AiModelPrice | null,
): { price: AiModelPrice; known: boolean } {
  if (override) return { price: override, known: true };
  const rows = table[provider];
  const price = rows?.[model] ?? rows?.['*'];
  return price
    ? { price, known: true }
    : { price: { inputMicrosPerMTok: 0, outputMicrosPerMTok: 0 }, known: false };
}

function assertTokens(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * Cost of a call in integer micro-units, rounded **up** to the next micro (never under-counts).
 * Exact integer arithmetic: `ceil((in × pIn + out × pOut) / 10⁶)` with the sum checked to stay a
 * safe integer (10⁹ tokens × 10⁶ micros per MTok still fits).
 */
export function costMicros(
  usage: Pick<AiUsage, 'inputTokens' | 'outputTokens'>,
  price: AiModelPrice,
): number {
  assertTokens(usage.inputTokens, 'inputTokens');
  assertTokens(usage.outputTokens, 'outputTokens');
  assertTokens(price.inputMicrosPerMTok, 'inputMicrosPerMTok');
  assertTokens(price.outputMicrosPerMTok, 'outputMicrosPerMTok');
  const numerator =
    usage.inputTokens * price.inputMicrosPerMTok + usage.outputTokens * price.outputMicrosPerMTok;
  if (!Number.isSafeInteger(numerator)) throw new RangeError('cost exceeds the safe integer range');
  const whole = Math.floor(numerator / 1_000_000);
  return numerator % 1_000_000 === 0 ? whole : whole + 1;
}

/** Per-user limits (requests and tokens per local day and month) and the per-minute rate. */
export interface AiQuotaLimits {
  readonly dailyRequests: number;
  readonly dailyTokens: number;
  readonly monthlyRequests: number;
  readonly monthlyTokens: number;
}

export interface AiUsagePolicy {
  readonly limits: AiQuotaLimits;
  /** Requests per user per minute, across every API/worker process (Redis fixed window). */
  readonly ratePerMinute: number;
  /** Tokens reserved before a call when the caller gives no estimate. */
  readonly reserveTokens: number;
  /** Global monthly cost cap (UTC month), micro-units; `null` = no cap; `0` = AI switched off. */
  readonly budgetMonthlyMicros: number | null;
  /** ISO 4217 code the prices and the cap are in. */
  readonly currency: string;
  /** Price override for the configured model (both env values set), else the table. */
  readonly priceOverride: AiModelPrice | null;
}

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const count = (fallback: number, max: number) =>
  z.coerce.number().int().min(0).max(max).default(fallback);
const optionalMicros = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
);

/**
 * Usage env settings, spread into a process's env schema next to `aiEnvShape`. Defaults are
 * conservative interim values (ROADMAP #52) until plans and entitlements exist (Phase 9).
 */
export const aiUsageEnvShape = {
  AI_QUOTA_DAILY_REQUESTS: count(50, 100_000),
  AI_QUOTA_DAILY_TOKENS: count(100_000, 100_000_000),
  AI_QUOTA_MONTHLY_REQUESTS: count(1_000, 1_000_000),
  AI_QUOTA_MONTHLY_TOKENS: count(1_000_000, 1_000_000_000),
  AI_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(10),
  AI_RESERVE_TOKENS: z.coerce.number().int().min(1).max(1_000_000).default(2_000),
  // Global monthly budget (UTC month) in micro-units of AI_COST_CURRENCY. Unset = no cap;
  // 0 = kill switch (every call is refused with AI_BUDGET_EXHAUSTED).
  AI_BUDGET_MONTHLY_MICROS: optionalMicros,
  AI_COST_CURRENCY: z
    .string()
    .regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. USD')
    .default('USD'),
  // Price override for the configured model, micro-units per million tokens (both or neither).
  AI_PRICE_INPUT_MICROS_PER_MTOK: optionalMicros,
  AI_PRICE_OUTPUT_MICROS_PER_MTOK: optionalMicros,
};

export const aiUsageEnvSchema = z.object(aiUsageEnvShape);
export type AiUsageEnv = z.output<typeof aiUsageEnvSchema>;

/** Settings that only make sense together; names the setting, never a value. */
export class AiUsageConfigError extends Error {
  override readonly name = 'AiUsageConfigError';
}

export function resolveAiUsagePolicy(env: AiUsageEnv): AiUsagePolicy {
  const pIn = env.AI_PRICE_INPUT_MICROS_PER_MTOK;
  const pOut = env.AI_PRICE_OUTPUT_MICROS_PER_MTOK;
  if ((pIn === undefined) !== (pOut === undefined)) {
    throw new AiUsageConfigError(
      'AI_PRICE_INPUT_MICROS_PER_MTOK and AI_PRICE_OUTPUT_MICROS_PER_MTOK must be set together.',
    );
  }
  return Object.freeze({
    limits: Object.freeze({
      dailyRequests: env.AI_QUOTA_DAILY_REQUESTS,
      dailyTokens: env.AI_QUOTA_DAILY_TOKENS,
      monthlyRequests: env.AI_QUOTA_MONTHLY_REQUESTS,
      monthlyTokens: env.AI_QUOTA_MONTHLY_TOKENS,
    }),
    ratePerMinute: env.AI_RATE_LIMIT_PER_MINUTE,
    reserveTokens: env.AI_RESERVE_TOKENS,
    budgetMonthlyMicros: env.AI_BUDGET_MONTHLY_MICROS ?? null,
    currency: env.AI_COST_CURRENCY,
    priceOverride:
      pIn === undefined || pOut === undefined
        ? null
        : Object.freeze({ inputMicrosPerMTok: pIn, outputMicrosPerMTok: pOut }),
  });
}
