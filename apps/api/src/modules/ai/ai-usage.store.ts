import { Injectable } from '@nestjs/common';
import type { AiFeature, AiQuotaLimits, AiUsageStatus } from '@habit/ai';
import type { AiLimitName } from '@habit/shared-types';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { AiCalendar, AiUsagePeriods } from './ai-usage.periods.js';

/** A reservation request: one call's estimate against the user's day and month and the budget. */
export interface AiReservation {
  readonly userId: string;
  readonly requestId: string;
  readonly feature: AiFeature;
  readonly provider: string;
  readonly model: string | null;
  readonly promptKey: string | null;
  readonly promptVersion: number | null;
  readonly tokens: number;
  readonly micros: number;
  readonly currency: string;
  readonly limits: AiQuotaLimits;
  /** `null` = no cap. */
  readonly budgetMicros: number | null;
  readonly periods: AiUsagePeriods;
}

export type AiReserveOutcome =
  | { readonly ok: true; readonly eventId: string }
  | { readonly ok: false; readonly refusal: 'quota'; readonly limit: AiLimitName }
  | { readonly ok: false; readonly refusal: 'budget' }
  | { readonly ok: false; readonly refusal: 'duplicate' };

/** How a reserved call ended, with what it actually used. */
export interface AiSettlement {
  readonly status: 'succeeded' | 'failed';
  readonly provider: string;
  readonly model: string | null;
  readonly errorCode: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly micros: number;
  readonly latencyMs: number;
}

export interface AiBlockedEvent {
  readonly userId: string;
  readonly feature: AiFeature;
  readonly provider: string;
  readonly model: string | null;
  readonly promptKey: string | null;
  readonly promptVersion: number | null;
  readonly status: Extract<AiUsageStatus, 'blocked_quota' | 'blocked_rate' | 'blocked_budget'>;
  readonly errorCode: string;
  readonly currency: string;
}

export interface AiCounterValues {
  readonly requests: number;
  readonly tokens: number;
}

class Refused extends Error {
  constructor(readonly outcome: Exclude<AiReserveOutcome, { ok: true }>) {
    super('refused');
  }
}

const asDate = (date: string) => new Date(`${date}T00:00:00.000Z`);

/**
 * PostgreSQL side of AI usage (backlog P7-02, ADR-0062 §2–§4): the ledger `ai_usage_events`, the
 * per-user counters `ai_usage_counters` and the global `ai_budget_counters`.
 *
 * Reservations are **conditional upserts** (`INSERT … ON CONFLICT DO UPDATE … WHERE used + n <=
 * limit`) on the day row, then the month row, then the budget row, in one transaction with the
 * ledger row. PostgreSQL re-checks the `WHERE` against the latest committed row version under
 * the row lock, so parallel reservations from any number of processes can never pass a limit.
 * The lock order (day → month → budget) is the same in every statement path, so no deadlock.
 */
@Injectable()
export class AiUsageStore {
  constructor(private readonly prisma: PrismaService) {}

  /** The user's time zone and calendar (profile defaults when no preferences row exists). */
  async preferences(userId: string): Promise<{ timeZone: string; calendar: AiCalendar }> {
    const prefs = await this.prisma.userPreference.findUnique({
      where: { userId },
      select: { timezone: true, calendar: true },
    });
    return { timeZone: prefs?.timezone ?? 'UTC', calendar: prefs?.calendar ?? 'gregorian' };
  }

  /** Spend recorded for a UTC month (reservations included), micro-units. */
  async budgetSpent(budgetMonth: string, currency: string): Promise<number> {
    const row = await this.prisma.aiBudgetCounter.findUnique({
      where: { periodStart_currency: { periodStart: asDate(budgetMonth), currency } },
      select: { costMicros: true },
    });
    return row ? Number(row.costMicros) : 0;
  }

  async reserve(r: AiReservation): Promise<AiReserveOutcome> {
    const { limits, periods } = r;
    // A first row is a plain INSERT (the WHERE guards only the update), so check the call alone.
    if (limits.dailyRequests < 1) return { ok: false, refusal: 'quota', limit: 'daily_requests' };
    if (limits.monthlyRequests < 1) {
      return { ok: false, refusal: 'quota', limit: 'monthly_requests' };
    }
    if (r.tokens > limits.dailyTokens)
      return { ok: false, refusal: 'quota', limit: 'daily_tokens' };
    if (r.tokens > limits.monthlyTokens) {
      return { ok: false, refusal: 'quota', limit: 'monthly_tokens' };
    }
    if (r.budgetMicros !== null && r.micros > r.budgetMicros) {
      return { ok: false, refusal: 'budget' };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const event = await tx.aiUsageEvent.create({
          data: {
            userId: r.userId,
            requestId: r.requestId,
            feature: r.feature,
            provider: r.provider,
            model: r.model,
            promptKey: r.promptKey,
            promptVersion: r.promptVersion,
            status: 'reserved',
            reservedTokens: r.tokens,
            reservedMicros: BigInt(r.micros),
            costMicros: BigInt(r.micros),
            currency: r.currency,
            quotaDay: asDate(periods.day.start),
            quotaMonth: asDate(periods.month.start),
            budgetMonth: asDate(periods.budgetMonth),
          },
          select: { id: true },
        });
        await this.take(tx, r, 'day', periods.day.start, limits.dailyRequests, limits.dailyTokens);
        await this.take(
          tx,
          r,
          'month',
          periods.month.start,
          limits.monthlyRequests,
          limits.monthlyTokens,
        );
        const budget = await tx.$queryRaw<{ requests: number }[]>`
          INSERT INTO ai_budget_counters AS b (period_start, currency, cost_micros, requests, updated_at)
          VALUES (${periods.budgetMonth}::date, ${r.currency}, ${BigInt(r.micros)}, 1, now())
          ON CONFLICT (period_start, currency) DO UPDATE
            SET cost_micros = b.cost_micros + EXCLUDED.cost_micros,
                requests = b.requests + 1,
                updated_at = now()
            WHERE ${r.budgetMicros === null ? null : BigInt(r.budgetMicros)}::bigint IS NULL
               OR b.cost_micros + EXCLUDED.cost_micros <= ${r.budgetMicros === null ? null : BigInt(r.budgetMicros)}::bigint
          RETURNING b.requests`;
        if (budget.length === 0) throw new Refused({ ok: false, refusal: 'budget' });
        return { ok: true as const, eventId: event.id };
      });
    } catch (error) {
      if (error instanceof Refused) return error.outcome;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { ok: false, refusal: 'duplicate' };
      }
      throw error;
    }
  }

  /** One conditional upsert; refuses (rolling the transaction back) when a limit would pass. */
  private async take(
    tx: DatabaseTransaction,
    r: AiReservation,
    period: 'day' | 'month',
    start: string,
    maxRequests: number,
    maxTokens: number,
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ requests: number }[]>`
      INSERT INTO ai_usage_counters AS c (user_id, period, period_start, requests, tokens, updated_at)
      VALUES (${r.userId}::uuid, ${period}, ${start}::date, 1, ${r.tokens}, now())
      ON CONFLICT (user_id, period, period_start) DO UPDATE
        SET requests = c.requests + 1, tokens = c.tokens + EXCLUDED.tokens, updated_at = now()
        WHERE c.requests + 1 <= ${maxRequests} AND c.tokens + EXCLUDED.tokens <= ${maxTokens}
      RETURNING c.requests`;
    if (rows.length > 0) return;
    const current = await tx.aiUsageCounter.findUnique({
      where: {
        userId_period_periodStart: { userId: r.userId, period, periodStart: asDate(start) },
      },
      select: { requests: true },
    });
    const requestsFull = (current?.requests ?? 0) + 1 > maxRequests;
    const limit: AiLimitName =
      period === 'day'
        ? requestsFull
          ? 'daily_requests'
          : 'daily_tokens'
        : requestsFull
          ? 'monthly_requests'
          : 'monthly_tokens';
    throw new Refused({ ok: false, refusal: 'quota', limit });
  }

  /**
   * Settles a reservation once: the ledger row gets the outcome and the counters move by
   * (actual − reserved) — a failed call refunds its tokens and cost but keeps the request
   * counted. A second settle of the same row changes nothing.
   */
  async settle(eventId: string, s: AiSettlement): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        {
          user_id: string;
          reserved_tokens: number;
          reserved_micros: bigint;
          quota_day: string;
          quota_month: string;
          budget_month: string;
          currency: string;
        }[]
      >`
        UPDATE ai_usage_events
        SET status = ${s.status}, provider = ${s.provider}, model = ${s.model},
            error_code = ${s.errorCode}, input_tokens = ${s.inputTokens},
            output_tokens = ${s.outputTokens}, total_tokens = ${s.totalTokens},
            cost_micros = ${BigInt(s.micros)}, latency_ms = ${s.latencyMs}, completed_at = now()
        WHERE id = ${eventId}::uuid AND status = 'reserved'
        RETURNING user_id::text, reserved_tokens, reserved_micros, quota_day::text,
                  quota_month::text, budget_month::text, currency`;
      const row = rows[0];
      if (!row) return false;
      const tokenDelta = s.totalTokens - row.reserved_tokens;
      const microDelta = BigInt(s.micros) - BigInt(row.reserved_micros);
      for (const [period, start] of [
        ['day', row.quota_day],
        ['month', row.quota_month],
      ] as const) {
        await tx.$executeRaw`
          UPDATE ai_usage_counters
          SET tokens = GREATEST(0, tokens + ${tokenDelta}), updated_at = now()
          WHERE user_id = ${row.user_id}::uuid AND period = ${period} AND period_start = ${start}::date`;
      }
      await tx.$executeRaw`
        UPDATE ai_budget_counters
        SET cost_micros = GREATEST(0, cost_micros + ${microDelta}), updated_at = now()
        WHERE period_start = ${row.budget_month}::date AND currency = ${row.currency}`;
      return true;
    });
  }

  /** A refusal: ledger row only (no reservation, no counter). */
  async recordBlocked(e: AiBlockedEvent): Promise<void> {
    await this.prisma.aiUsageEvent.create({
      data: {
        userId: e.userId,
        feature: e.feature,
        provider: e.provider,
        model: e.model,
        promptKey: e.promptKey,
        promptVersion: e.promptVersion,
        status: e.status,
        errorCode: e.errorCode,
        currency: e.currency,
        completedAt: new Date(),
      },
    });
  }

  /** Counter values of the user's current day and month (zeros when nothing was used). */
  async counters(
    userId: string,
    periods: AiUsagePeriods,
  ): Promise<{ day: AiCounterValues; month: AiCounterValues }> {
    const rows = await this.prisma.aiUsageCounter.findMany({
      where: {
        userId,
        OR: [
          { period: 'day', periodStart: asDate(periods.day.start) },
          { period: 'month', periodStart: asDate(periods.month.start) },
        ],
      },
      select: { period: true, requests: true, tokens: true },
    });
    const of = (period: string) => {
      const row = rows.find((r) => r.period === period);
      return { requests: row?.requests ?? 0, tokens: row?.tokens ?? 0 };
    };
    return { day: of('day'), month: of('month') };
  }
}
