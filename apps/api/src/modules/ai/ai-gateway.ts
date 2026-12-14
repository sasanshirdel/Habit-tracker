import { randomUUID } from 'node:crypto';
import { HttpStatus, Logger } from '@nestjs/common';
import {
  AI_FEATURES,
  costMicros,
  isAiError,
  priceFor,
  type AiFeature,
  type AiProvider,
  type AiQuotaLimits,
  type AiResultMeta,
  type AiUsagePolicy,
} from '@habit/ai';
import type { AiErrorDetails, AiUsageResponse } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import type { RateLimitStore } from '../../rate-limit/index.js';
import {
  effectiveAiSettings,
  NO_AI_OVERRIDES,
  providerWithModel,
  type AiEffectiveSettings,
  type AiRuntimeSource,
} from './ai-runtime-settings.js';
import { aiUsagePeriods, nextUtcMonth, secondsUntil } from './ai-usage.periods.js';
import type { AiSettlement, AiUsageStore } from './ai-usage.store.js';

/** What one gateway run is for. Metadata only: never the prompt or user content. */
export interface AiRunContext {
  readonly userId: string;
  readonly feature: AiFeature;
  /**
   * Idempotency id (UUID), unique per user: the same id twice is refused with
   * `IDEMPOTENCY_KEY_REUSED`, so a retried client request can never be counted or charged twice.
   * Generated when omitted.
   */
  readonly requestId?: string;
  /** The prompt version the call renders (`AiPromptService.render`), for the ledger. */
  readonly prompt?: { readonly key: string; readonly version: number };
  /** Tokens to reserve (input + max output); default `AI_RESERVE_TOKENS`. */
  readonly estimatedTokens?: number;
}

/** One line per gateway outcome, metadata only — the hook a metrics exporter can replace. */
export interface AiUsageEvent {
  readonly feature: AiFeature;
  readonly status: 'succeeded' | 'failed' | 'blocked_quota' | 'blocked_rate' | 'blocked_budget';
  readonly provider: string;
  readonly model: string | null;
  readonly code?: string;
  readonly totalTokens?: number;
  readonly costMicros?: number;
  readonly latencyMs?: number;
  readonly priceKnown?: boolean;
}

export interface AiUsageSink {
  record(event: AiUsageEvent): void;
}

/** Default sink: one structured log line (no user id, no content); admin views are Phase 10. */
export class LogAiUsageSink implements AiUsageSink {
  private readonly logger = new Logger('AiUsage');

  record(event: AiUsageEvent): void {
    const line = { msg: 'ai usage', ...event };
    if (event.status === 'succeeded') this.logger.debug(line);
    else this.logger.log(line);
  }
}

export interface AiGatewayDeps {
  readonly provider: AiProvider;
  readonly store: AiUsageStore;
  readonly rateLimit: RateLimitStore;
  readonly policy: AiUsagePolicy;
  readonly sink?: AiUsageSink;
  readonly now?: () => Date;
  /**
   * P9-02 (ADR-0075): the user's monthly AI limits from their plan (`ai.monthly_requests`,
   * `ai.monthly_tokens`); `null` = the plan sets no limit, so the env limit applies. Without it
   * (unit tests) the env limits apply to everyone, as before.
   */
  readonly planLimits?: (userId: string) => Promise<AiPlanLimits>;
  /**
   * P10-09 (ADR-0096): the super-admin's runtime overrides (provider off, model, global limits,
   * rate, budget), read on every call. Without it (unit tests) the environment applies as before.
   */
  readonly runtime?: AiRuntimeSource;
  /** The server-configured models an override may select (`AiConfig.modelOptions`). */
  readonly modelOptions?: readonly string[];
}

/** Monthly AI limits a plan grants; `null` = unlimited by the plan (the env cap still applies). */
export interface AiPlanLimits {
  readonly monthlyRequests: number | null;
  readonly monthlyTokens: number | null;
}

/** Rate-limit window of the per-user AI limit. */
export const AI_RATE_WINDOW_MS = 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function aiError(
  status: HttpStatus,
  code:
    | 'AI_RATE_LIMITED'
    | 'AI_QUOTA_EXCEEDED'
    | 'AI_BUDGET_EXHAUSTED'
    | 'AI_UNAVAILABLE'
    | 'AI_CONTENT_BLOCKED',
  message: string,
  details: AiErrorDetails,
): ApiException {
  return new ApiException(status, code, message, details);
}

/**
 * The only way product code calls AI (backlog P7-02, ADR-0062). `run` enforces, in order:
 *
 * 1. **availability** — the `none` provider answers 503 `AI_UNAVAILABLE` (nothing recorded);
 * 2. **budget kill switch** — the global UTC-month cap (`AI_BUDGET_MONTHLY_MICROS`; 0 = off) →
 *    503 `AI_BUDGET_EXHAUSTED`;
 * 3. **rate limit** — per user per minute across processes (Redis fixed window) → 429
 *    `AI_RATE_LIMITED` + `Retry-After`; Redis unreachable → **fail closed**, 503 `AI_UNAVAILABLE`;
 * 4. **quota reservation** — estimate against the local day and month counters and the budget,
 *    atomically in PostgreSQL → 429 `AI_QUOTA_EXCEEDED` + `Retry-After` (until the period resets);
 * 5. **the call**, then **settlement** — the ledger row gets tokens, cost and latency, and the
 *    counters are reconciled with the actual tokens (a failure refunds tokens and cost, the
 *    request still counts).
 *
 * Provider errors surface as 503 `AI_UNAVAILABLE` (`details.reason` = the `AI_*` code) or 422
 * `AI_CONTENT_BLOCKED`.
 */
export class AiGateway {
  private readonly sink: AiUsageSink;
  private readonly now: () => Date;

  constructor(private readonly deps: AiGatewayDeps) {
    this.sink = deps.sink ?? new LogAiUsageSink();
    this.now = deps.now ?? (() => new Date());
  }

  get provider(): AiProvider {
    return this.deps.provider;
  }

  /** The settings in force now: the environment with the admin's runtime overrides applied. */
  async settings(): Promise<AiEffectiveSettings> {
    const { provider, policy, runtime, modelOptions } = this.deps;
    const overrides = runtime ? await runtime.read() : NO_AI_OVERRIDES;
    return effectiveAiSettings(provider, policy, modelOptions ?? [], overrides);
  }

  /** Whether AI calls can run now (configured provider, not switched off by an admin). */
  async available(): Promise<boolean> {
    if (!this.deps.provider.enabled) return false;
    return (await this.settings()).enabled;
  }

  async run<T extends AiResultMeta>(
    context: AiRunContext,
    call: (provider: AiProvider) => Promise<T>,
  ): Promise<T> {
    const { store, policy } = this.deps;
    if (!(AI_FEATURES as readonly string[]).includes(context.feature)) {
      throw new RangeError('Unknown AI feature');
    }
    if (context.requestId !== undefined && !UUID.test(context.requestId)) {
      throw new RangeError('requestId must be a UUID');
    }
    const estimate = context.estimatedTokens ?? policy.reserveTokens;
    if (!Number.isSafeInteger(estimate) || estimate < 1) {
      throw new RangeError('estimatedTokens must be a positive integer');
    }
    if (!this.deps.provider.enabled) {
      throw aiError(HttpStatus.SERVICE_UNAVAILABLE, 'AI_UNAVAILABLE', 'AI is not available.', {
        reason: 'disabled',
      });
    }
    // 1b. The admin's runtime settings (ADR-0096): read once per call, so a change applies to the
    // next call in every process. A provider switched off by an admin records nothing, like `none`.
    const settings = await this.settings();
    if (!settings.enabled) {
      throw aiError(HttpStatus.SERVICE_UNAVAILABLE, 'AI_UNAVAILABLE', 'AI is not available.', {
        reason: 'disabled_by_admin',
      });
    }
    const provider = providerWithModel(this.deps.provider, settings.model);
    const now = this.now();
    const model = provider.model;
    const base = {
      userId: context.userId,
      feature: context.feature,
      provider: provider.name,
      model,
      promptKey: context.prompt?.key ?? null,
      promptVersion: context.prompt?.version ?? null,
      currency: policy.currency,
    };
    const blocked = async (
      status: 'blocked_quota' | 'blocked_rate' | 'blocked_budget',
      errorCode: string,
    ) => {
      await store.recordBlocked({ ...base, status, errorCode });
      this.sink.record({
        feature: context.feature,
        status,
        provider: provider.name,
        model,
        code: errorCode,
      });
    };

    // 2. Budget kill switch (cheap read; the reservation below re-checks it atomically).
    const budgetMonth = `${now.toISOString().slice(0, 7)}-01`;
    const cap = settings.budgetMonthlyMicros;
    if (
      cap !== null &&
      (cap === 0 || (await store.budgetSpent(budgetMonth, policy.currency)) >= cap)
    ) {
      await blocked('blocked_budget', 'AI_BUDGET_EXHAUSTED');
      throw this.budgetError(now, budgetMonth);
    }

    // 3. Per-user rate limit across processes; fail closed when Redis cannot answer.
    let hit;
    try {
      hit = await this.deps.rateLimit.hit(`ai:user:${context.userId}`, AI_RATE_WINDOW_MS);
    } catch {
      throw aiError(HttpStatus.SERVICE_UNAVAILABLE, 'AI_UNAVAILABLE', 'AI is not available.', {
        reason: 'rate_limiter_unavailable',
        retryAfterSeconds: 5,
      });
    }
    if (hit.count > settings.ratePerMinute) {
      await blocked('blocked_rate', 'AI_RATE_LIMITED');
      throw aiError(HttpStatus.TOO_MANY_REQUESTS, 'AI_RATE_LIMITED', 'Too many AI requests.', {
        retryAfterSeconds: Math.max(1, Math.ceil(hit.resetMs / 1000)),
      });
    }

    // 4. Reserve the estimate against the day, the month and the budget (atomic).
    const prefs = await store.preferences(context.userId);
    const periods = aiUsagePeriods(now, prefs.timeZone, prefs.calendar);
    const { price, known: priceKnown } = priceFor(
      provider.name,
      model ?? '*',
      undefined,
      policy.priceOverride,
    );
    const worstPrice = Math.max(price.inputMicrosPerMTok, price.outputMicrosPerMTok);
    const reservedMicros = costMicros(
      { inputTokens: 0, outputTokens: estimate },
      { inputMicrosPerMTok: 0, outputMicrosPerMTok: worstPrice },
    );
    const reserved = await store.reserve({
      ...base,
      requestId: context.requestId ?? randomUUID(),
      tokens: estimate,
      micros: reservedMicros,
      limits: await this.limitsFor(context.userId, settings),
      budgetMicros: cap,
      periods,
    });
    if (!reserved.ok) {
      if (reserved.refusal === 'duplicate') {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'IDEMPOTENCY_KEY_REUSED',
          'This AI request id was already used.',
        );
      }
      if (reserved.refusal === 'budget') {
        await blocked('blocked_budget', 'AI_BUDGET_EXHAUSTED');
        throw this.budgetError(now, periods.budgetMonth);
      }
      await blocked('blocked_quota', 'AI_QUOTA_EXCEEDED');
      const resetsAt = reserved.limit.startsWith('daily')
        ? periods.day.resetsAt
        : periods.month.resetsAt;
      throw aiError(
        HttpStatus.TOO_MANY_REQUESTS,
        'AI_QUOTA_EXCEEDED',
        'AI usage limit reached for this period.',
        { limit: reserved.limit, resetsAt, retryAfterSeconds: secondsUntil(now, resetsAt) },
      );
    }

    // 5. The call, then settlement (exactly once).
    const started = this.now().getTime();
    let result: T;
    try {
      result = await call(provider);
    } catch (error) {
      const latencyMs = Math.max(0, this.now().getTime() - started);
      const code = isAiError(error) ? error.code : null;
      await this.settle(reserved.eventId, context.feature, {
        status: 'failed',
        provider: provider.name,
        model,
        errorCode: code,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        micros: 0,
        latencyMs,
      });
      if (!isAiError(error)) throw error;
      if (error.code === 'AI_CONTENT_BLOCKED') {
        throw aiError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'AI_CONTENT_BLOCKED',
          'The AI request was refused by the content policy.',
          {},
        );
      }
      const details: AiErrorDetails = { reason: error.code };
      if (error.retryAfterMs !== undefined) {
        details.retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
      }
      throw aiError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'AI_UNAVAILABLE',
        'AI is not available.',
        details,
      );
    }
    const { usage } = result;
    await this.settle(
      reserved.eventId,
      context.feature,
      {
        status: 'succeeded',
        provider: result.provider,
        model: result.model,
        errorCode: null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        micros: costMicros(
          usage,
          priceFor(result.provider, result.model, undefined, policy.priceOverride).price,
        ),
        latencyMs: Math.max(0, Math.round(result.latencyMs)),
      },
      priceKnown,
    );
    return result;
  }

  /** The user's usage vs limits for today and this month (no cost shown to users). */
  async usage(userId: string): Promise<AiUsageResponse> {
    const { store } = this.deps;
    const settings = await this.settings();
    const prefs = await store.preferences(userId);
    const periods = aiUsagePeriods(this.now(), prefs.timeZone, prefs.calendar);
    const counters = await store.counters(userId, periods);
    const limits = await this.limitsFor(userId, settings);
    return {
      enabled: settings.enabled,
      timeZone: periods.timeZone,
      calendar: periods.calendar,
      today: {
        ...periods.day,
        requests: { used: counters.day.requests, limit: limits.dailyRequests },
        tokens: { used: counters.day.tokens, limit: limits.dailyTokens },
      },
      month: {
        ...periods.month,
        requests: { used: counters.month.requests, limit: limits.monthlyRequests },
        tokens: { used: counters.month.tokens, limit: limits.monthlyTokens },
      },
      ratePerMinute: settings.ratePerMinute,
    };
  }

  /**
   * The quota limits for one user: daily limits from the admin's override or env (ADR-0062,
   * ADR-0096); monthly limits from the user's plan when it sets them (P9-02, ADR-0075), else the
   * admin's override or env. With the seeded free plan (1,000 requests, 1,000,000 tokens) and no
   * override this equals the ADR-0062 defaults.
   */
  private async limitsFor(userId: string, settings: AiEffectiveSettings): Promise<AiQuotaLimits> {
    const base = settings.limits;
    if (!this.deps.planLimits) return base;
    const plan = await this.deps.planLimits(userId);
    return {
      ...base,
      monthlyRequests: plan.monthlyRequests ?? base.monthlyRequests,
      monthlyTokens: plan.monthlyTokens ?? base.monthlyTokens,
    };
  }

  private async settle(
    eventId: string,
    feature: AiFeature,
    settlement: AiSettlement,
    priceKnown = true,
  ): Promise<void> {
    await this.deps.store.settle(eventId, settlement);
    this.sink.record({
      feature,
      status: settlement.status,
      provider: settlement.provider,
      model: settlement.model,
      ...(settlement.errorCode ? { code: settlement.errorCode } : {}),
      totalTokens: settlement.totalTokens,
      costMicros: settlement.micros,
      latencyMs: settlement.latencyMs,
      priceKnown,
    });
  }

  private budgetError(now: Date, budgetMonth: string): ApiException {
    const resetsAt = nextUtcMonth(budgetMonth);
    return aiError(HttpStatus.SERVICE_UNAVAILABLE, 'AI_BUDGET_EXHAUSTED', 'AI is paused for now.', {
      resetsAt,
      retryAfterSeconds: secondsUntil(now, resetsAt),
    });
  }
}
