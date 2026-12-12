import { Injectable } from '@nestjs/common';
import { DatabaseHealthIndicator, PrismaService } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { RedisHealthIndicator } from '../../queue/index.js';
import {
  ACTIVITY_WINDOWS,
  BACKING_PAYMENT_STATUSES,
  DASHBOARD_DEFINITIONS_VERSION,
  FAILED_PAYMENT_STATUSES,
  PAID_PAYMENT_STATUSES,
  PAYING_STATUSES,
  SUBSCRIBER_STATUSES_FOR_CHURN,
  churnRate,
  fillDailySeries,
  paymentSuccessRate,
  periodRange,
  rateOf,
  recurringRevenue,
  unavailable,
  type BillingInterval,
  type CurrencyRevenue,
  type RateMetric,
  type Unavailable,
} from './admin-dashboard-metrics.js';

/**
 * Owner dashboard metrics (backlog P10-06 part 2, ADR-0090, `docs/metrics/admin-dashboard.md`):
 * aggregate-only reads for `GET /api/v1/admin/dashboard/*` (`dashboard.read`). Every query
 * returns counts and sums — never a user id, address, name or any other per-user value — and
 * nothing is stored or cached: each read recomputes from the source tables (the indexes of
 * migration `20270113090000_admin_dashboard_metrics` keep the period scans bounded).
 *
 * Time is UTC throughout: periods are inclusive UTC days read as `[from 00:00, to+1 00:00)`,
 * capped at the read instant; activity windows trail the read instant.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const list = (values: readonly string[]) => Prisma.join(values.map((v) => Prisma.sql`${v}`));

export interface OverviewMetrics {
  readonly definitionsVersion: number;
  readonly generatedAt: string;
  readonly users: {
    /** Accounts not deleted. */
    readonly total: number;
    /** Accounts deleted by their owner and waiting for the purge (not in `total`). */
    readonly pendingDeletion: number;
    readonly active: { readonly dau: number; readonly wau: number; readonly mau: number };
  };
  readonly subscriptions: {
    /** Live subscriptions to a non-free plan of non-deleted accounts, by state. */
    readonly byStatus: Readonly<Record<string, number>>;
    /** Paying subscribers: a paying state and a backing payment. */
    readonly paying: number;
    /** Paying-state subscriptions without any backing payment (granted, not bought). */
    readonly unpaid: number;
  };
  readonly revenue: { readonly byCurrency: readonly CurrencyRevenue[] };
  readonly unavailable: Readonly<
    Record<'acquisitionChannels' | 'onboardingCompletion', Unavailable>
  >;
}

export interface MoneyByCurrency {
  readonly currency: string;
  readonly amountMinor: string;
}

export interface PeriodMetrics {
  readonly definitionsVersion: number;
  readonly generatedAt: string;
  readonly period: {
    readonly from: string;
    readonly to: string;
    readonly startsAt: string;
    /** The end of the period, or the read instant when the period has not ended yet. */
    readonly endsAt: string;
  };
  readonly registrations: {
    readonly total: number;
    readonly daily: readonly { readonly day: string; readonly count: number }[];
  };
  readonly churn: RateMetric & {
    readonly subscribersAtStart: number;
    readonly subscribersAtEnd: number;
  };
  readonly conversion: RateMetric & { readonly newPayingCustomers: number };
  readonly payments: {
    readonly successRate: RateMetric;
    readonly pending: number;
    readonly byProvider: readonly {
      readonly provider: string;
      readonly successRate: RateMetric;
      readonly pending: number;
    }[];
    /** Σ amount of paid payments created in the period, per currency (gross). */
    readonly paidMinor: readonly MoneyByCurrency[];
    /** Σ refunded amount recorded on those payments so far, per currency. */
    readonly refundedMinor: readonly MoneyByCurrency[];
  };
  readonly ai: {
    readonly requests: number;
    readonly succeeded: number;
    readonly failed: number;
    /** Refused before a provider call (quota, rate limit, budget). */
    readonly blocked: number;
    readonly users: number;
    readonly inputTokens: string;
    readonly outputTokens: string;
    readonly totalTokens: string;
    /** Settled estimated cost in micro-units per currency (succeeded + failed calls). */
    readonly costMicros: readonly { readonly currency: string; readonly amountMicros: string }[];
    readonly errorRate: RateMetric;
    readonly providers: readonly string[];
  };
}

export interface HealthMetrics {
  readonly generatedAt: string;
  readonly database: 'up' | 'down';
  readonly redis: 'up' | 'down';
  /** Payment webhook events not processed yet (received or failed, waiting for a retry). */
  readonly webhookBacklog: number | null;
  /** Webhook events dead-lettered in the last 7 days. */
  readonly webhookDeadLast7Days: number | null;
  /** Payments still pending more than an hour after they were created. */
  readonly paymentsPendingOverOneHour: number | null;
}

/** Non-free subscription joined to its plan key, for one account that is not deleted. */
const PAID_PLAN_JOIN = Prisma.sql`
  JOIN plan_versions v ON v.id = a.plan_version_id
  JOIN plans pl ON pl.id = v.plan_id AND pl.key <> 'free'
  JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL`;

@Injectable()
export class AdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly database: DatabaseHealthIndicator,
    private readonly redis: RedisHealthIndicator,
  ) {}

  async overview(now: Date): Promise<OverviewMetrics> {
    const [users, active, statuses, revenue] = await Promise.all([
      this.prisma.$queryRaw<{ total: number; pending_deletion: number }[]>`
        SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL)::int AS total,
               COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS pending_deletion
        FROM users`,
      this.activeUsers(now),
      this.prisma.$queryRaw<{ status: string; n: number }[]>`
        SELECT a.status, COUNT(*)::int AS n
        FROM user_plan_assignments a ${PAID_PLAN_JOIN}
        WHERE a.status IN ('trial', 'active', 'past_due', 'grace', 'suspended')
        GROUP BY a.status ORDER BY a.status`,
      this.prisma.$queryRaw<
        { currency: string | null; interval: string | null; subscribers: number; amount: string }[]
      >`
        WITH live AS (
          SELECT DISTINCT a.user_id
          FROM user_plan_assignments a ${PAID_PLAN_JOIN}
          WHERE a.status IN (${list(PAYING_STATUSES)})
        ), latest AS (
          SELECT DISTINCT ON (pm.user_id) pm.user_id, pm.currency, pm.billing_interval,
                 pm.amount_minor
          FROM payments pm JOIN live l ON l.user_id = pm.user_id
          WHERE pm.status IN (${list(BACKING_PAYMENT_STATUSES)})
            AND COALESCE(pm.settled_at, pm.created_at) <= ${now}
          ORDER BY pm.user_id, COALESCE(pm.settled_at, pm.created_at) DESC, pm.id DESC
        )
        SELECT l.currency, l.billing_interval AS interval, COUNT(*)::int AS subscribers,
               COALESCE(SUM(l.amount_minor), 0)::text AS amount
        FROM live
        LEFT JOIN latest l ON l.user_id = live.user_id
        GROUP BY l.currency, l.billing_interval`,
    ]);
    const byStatus: Record<string, number> = {};
    for (const row of statuses) byStatus[row.status] = row.n;
    let unpaid = 0;
    const groups = [];
    for (const row of revenue) {
      if (row.currency === null) {
        unpaid += row.subscribers;
        continue;
      }
      groups.push({
        currency: row.currency,
        interval: row.interval as BillingInterval | null,
        subscribers: row.subscribers,
        amountMinor: BigInt(row.amount),
      });
    }
    return {
      definitionsVersion: DASHBOARD_DEFINITIONS_VERSION,
      generatedAt: now.toISOString(),
      users: {
        total: users[0]?.total ?? 0,
        pendingDeletion: users[0]?.pending_deletion ?? 0,
        active,
      },
      subscriptions: {
        byStatus,
        paying: groups.reduce((sum, g) => sum + g.subscribers, 0),
        unpaid,
      },
      revenue: { byCurrency: recurringRevenue(groups) },
      unavailable: {
        // No acquisition source is recorded at registration.
        acquisitionChannels: unavailable('no_source'),
        // Onboarding progress is kept on the device only (ADR-0038), never sent to the API.
        onboardingCompletion: unavailable('no_source'),
      },
    };
  }

  /**
   * DAU / WAU / MAU: distinct accounts (not deleted) with a signed-in request (session
   * `last_used_at`) or a habit check-in (`created_at`) in the trailing 1 / 7 / 30 days.
   */
  private async activeUsers(now: Date): Promise<{ dau: number; wau: number; mau: number }> {
    const since = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const mauStart = since(ACTIVITY_WINDOWS.mau);
    const rows = await this.prisma.$queryRaw<{ dau: number; wau: number; mau: number }[]>`
      WITH activity AS (
        SELECT user_id, MAX(last_used_at) AS at FROM user_sessions
        WHERE last_used_at > ${mauStart} AND last_used_at <= ${now} GROUP BY user_id
        UNION ALL
        SELECT user_id, MAX(created_at) AS at FROM habit_check_ins
        WHERE created_at > ${mauStart} AND created_at <= ${now} GROUP BY user_id
      ), latest AS (
        SELECT a.user_id, MAX(a.at) AS at
        FROM activity a JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL
        GROUP BY a.user_id
      )
      SELECT COUNT(*) FILTER (WHERE at > ${since(ACTIVITY_WINDOWS.dau)})::int AS dau,
             COUNT(*) FILTER (WHERE at > ${since(ACTIVITY_WINDOWS.wau)})::int AS wau,
             COUNT(*)::int AS mau
      FROM latest`;
    return rows[0] ?? { dau: 0, wau: 0, mau: 0 };
  }

  /**
   * The accounts that were subscribers at instant `t` (definitions §4.4): the newest subscription
   * event before `t` (across the account's subscriptions) left a non-free subscription in a
   * paying or canceled-but-running state, and a paid payment was settled before `t`.
   */
  private subscribersAt(t: Date): Prisma.Sql {
    return Prisma.sql`
      SELECT s.user_id FROM (
        SELECT DISTINCT ON (e.user_id) e.user_id, e.to_status, pl.key
        FROM subscription_events e
        JOIN user_plan_assignments a ON a.id = e.assignment_id
        JOIN plan_versions v ON v.id = a.plan_version_id
        JOIN plans pl ON pl.id = v.plan_id
        WHERE e.occurred_at < ${t}
        ORDER BY e.user_id, e.occurred_at DESC, e.id DESC
      ) s
      WHERE s.key <> 'free' AND s.to_status IN (${list(SUBSCRIBER_STATUSES_FOR_CHURN)})
        AND EXISTS (
          SELECT 1 FROM payments pm
          WHERE pm.user_id = s.user_id AND pm.status IN (${list(PAID_PAYMENT_STATUSES)})
            AND COALESCE(pm.settled_at, pm.created_at) < ${t}
        )`;
  }

  async period(from: string, to: string, now: Date): Promise<PeriodMetrics> {
    const range = periodRange(from, to);
    const startsAt = range.startsAt;
    const endsAt = range.endsAt.getTime() > now.getTime() ? now : range.endsAt;
    const paid = list(PAID_PAYMENT_STATUSES);

    const [registrations, churn, conversion, payments, ai, aiUsers] = await Promise.all([
      this.prisma.$queryRaw<{ day: string; count: number }[]>`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
        FROM users WHERE created_at >= ${startsAt} AND created_at < ${endsAt}
        GROUP BY 1`,
      this.prisma.$queryRaw<{ at_start: number; at_end: number; churned: number }[]>`
        WITH s AS (${this.subscribersAt(startsAt)}), e AS (${this.subscribersAt(endsAt)})
        SELECT (SELECT COUNT(*) FROM s)::int AS at_start,
               (SELECT COUNT(*) FROM e)::int AS at_end,
               (SELECT COUNT(*) FROM s WHERE NOT EXISTS (
                  SELECT 1 FROM e WHERE e.user_id = s.user_id))::int AS churned`,
      this.prisma.$queryRaw<{ registered: number; converted: number; new_paying: number }[]>`
        WITH first_paid AS (
          SELECT user_id, MIN(COALESCE(settled_at, created_at)) AS at
          FROM payments WHERE status IN (${paid}) GROUP BY user_id
        )
        SELECT
          (SELECT COUNT(*) FROM users WHERE created_at >= ${startsAt} AND created_at < ${endsAt})::int
            AS registered,
          (SELECT COUNT(*) FROM users u JOIN first_paid f ON f.user_id = u.id
            WHERE u.created_at >= ${startsAt} AND u.created_at < ${endsAt} AND f.at < ${endsAt})::int
            AS converted,
          (SELECT COUNT(*) FROM first_paid WHERE at >= ${startsAt} AND at < ${endsAt})::int
            AS new_paying`,
      this.prisma.$queryRaw<
        {
          provider: string;
          currency: string;
          status: string;
          n: number;
          amount: string;
          refunded: string;
        }[]
      >`
        SELECT provider, currency, status, COUNT(*)::int AS n,
               SUM(amount_minor)::text AS amount, SUM(refunded_minor)::text AS refunded
        FROM payments WHERE created_at >= ${startsAt} AND created_at < ${endsAt}
        GROUP BY provider, currency, status`,
      this.prisma.$queryRaw<
        {
          provider: string;
          currency: string;
          status: string;
          n: number;
          input: string;
          output: string;
          total: string;
          cost: string;
        }[]
      >`
        SELECT provider, currency, status, COUNT(*)::int AS n,
               SUM(input_tokens)::text AS input, SUM(output_tokens)::text AS output,
               SUM(total_tokens)::text AS total, SUM(cost_micros)::text AS cost
        FROM ai_usage_events WHERE created_at >= ${startsAt} AND created_at < ${endsAt}
        GROUP BY provider, currency, status`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(DISTINCT user_id)::int AS n FROM ai_usage_events
        WHERE created_at >= ${startsAt} AND created_at < ${endsAt}`,
    ]);

    const daily = fillDailySeries(from, to, registrations);
    const c = churn[0] ?? { at_start: 0, at_end: 0, churned: 0 };
    const conv = conversion[0] ?? { registered: 0, converted: 0, new_paying: 0 };

    return {
      definitionsVersion: DASHBOARD_DEFINITIONS_VERSION,
      generatedAt: now.toISOString(),
      period: { from, to, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
      registrations: { total: daily.reduce((sum, d) => sum + d.count, 0), daily },
      churn: {
        ...churnRate(c.at_start, c.churned),
        subscribersAtStart: c.at_start,
        subscribersAtEnd: c.at_end,
      },
      conversion: {
        ...rateOf(conv.converted, conv.registered),
        newPayingCustomers: conv.new_paying,
      },
      payments: summarisePayments(payments),
      ai: summariseAi(ai, aiUsers[0]?.n ?? 0),
    };
  }

  async health(now: Date): Promise<HealthMetrics> {
    const [database, redis] = await Promise.all([this.database.check(), this.redis.check()]);
    let backlog: number | null = null;
    let dead: number | null = null;
    let pending: number | null = null;
    if (database === 'up') {
      const rows = await this.prisma.$queryRaw<
        { backlog: number; dead: number; pending: number }[]
      >`
        SELECT
          (SELECT COUNT(*) FROM payment_webhook_events WHERE status IN ('received', 'failed'))::int
            AS backlog,
          (SELECT COUNT(*) FROM payment_webhook_events
            WHERE status = 'dead' AND received_at >= ${new Date(now.getTime() - 7 * DAY_MS)})::int
            AS dead,
          (SELECT COUNT(*) FROM payments
            WHERE status = 'pending' AND created_at < ${new Date(now.getTime() - HOUR_MS)})::int
            AS pending`;
      backlog = rows[0]?.backlog ?? 0;
      dead = rows[0]?.dead ?? 0;
      pending = rows[0]?.pending ?? 0;
    }
    return {
      generatedAt: now.toISOString(),
      database,
      redis,
      webhookBacklog: backlog,
      webhookDeadLast7Days: dead,
      paymentsPendingOverOneHour: pending,
    };
  }
}

const isPaid = (status: string) => (PAID_PAYMENT_STATUSES as readonly string[]).includes(status);
const isFailed = (status: string) =>
  (FAILED_PAYMENT_STATUSES as readonly string[]).includes(status);

const sortedMoney = (map: Map<string, bigint>): MoneyByCurrency[] =>
  [...map.entries()]
    .filter(([, v]) => v > 0n)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, v]) => ({ currency, amountMinor: v.toString() }));

/** Payment outcomes of a period from rows grouped by provider, currency and status. */
export function summarisePayments(
  rows: readonly {
    provider: string;
    currency: string;
    status: string;
    n: number;
    amount: string;
    refunded: string;
  }[],
): PeriodMetrics['payments'] {
  const providers = new Map<string, { paid: number; failed: number; pending: number }>();
  const paidMinor = new Map<string, bigint>();
  const refundedMinor = new Map<string, bigint>();
  let paidCount = 0;
  let failedCount = 0;
  let pending = 0;
  for (const row of rows) {
    const p = providers.get(row.provider) ?? { paid: 0, failed: 0, pending: 0 };
    if (isPaid(row.status)) {
      p.paid += row.n;
      paidCount += row.n;
      paidMinor.set(row.currency, (paidMinor.get(row.currency) ?? 0n) + BigInt(row.amount));
      refundedMinor.set(
        row.currency,
        (refundedMinor.get(row.currency) ?? 0n) + BigInt(row.refunded),
      );
    } else if (isFailed(row.status)) {
      p.failed += row.n;
      failedCount += row.n;
    } else {
      p.pending += row.n;
      pending += row.n;
    }
    providers.set(row.provider, p);
  }
  return {
    successRate: paymentSuccessRate({ paid: paidCount, failed: failedCount }),
    pending,
    byProvider: [...providers.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([provider, p]) => ({
        provider,
        successRate: paymentSuccessRate(p),
        pending: p.pending,
      })),
    paidMinor: sortedMoney(paidMinor),
    refundedMinor: sortedMoney(refundedMinor),
  };
}

/** AI usage of a period from rows grouped by provider, currency and status. */
export function summariseAi(
  rows: readonly {
    provider: string;
    currency: string;
    status: string;
    n: number;
    input: string;
    output: string;
    total: string;
    cost: string;
  }[],
  users: number,
): PeriodMetrics['ai'] {
  let requests = 0;
  let succeeded = 0;
  let failed = 0;
  let blocked = 0;
  let input = 0n;
  let output = 0n;
  let total = 0n;
  const cost = new Map<string, bigint>();
  const providers = new Set<string>();
  for (const row of rows) {
    requests += row.n;
    providers.add(row.provider);
    if (row.status === 'succeeded') succeeded += row.n;
    else if (row.status === 'failed') failed += row.n;
    else if (row.status.startsWith('blocked_')) blocked += row.n;
    // Settled calls only: a `reserved` row still holds an estimate, a refusal costs nothing.
    if (row.status === 'succeeded' || row.status === 'failed') {
      input += BigInt(row.input);
      output += BigInt(row.output);
      total += BigInt(row.total);
      cost.set(row.currency, (cost.get(row.currency) ?? 0n) + BigInt(row.cost));
    }
  }
  return {
    requests,
    succeeded,
    failed,
    blocked,
    users,
    inputTokens: input.toString(),
    outputTokens: output.toString(),
    totalTokens: total.toString(),
    costMicros: [...cost.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([currency, v]) => ({ currency, amountMicros: v.toString() })),
    errorRate: rateOf(failed, succeeded + failed),
    providers: [...providers].sort(),
  };
}
