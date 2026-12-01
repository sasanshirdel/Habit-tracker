import { Injectable, Logger } from '@nestjs/common';
import {
  addDays,
  computeAnalytics,
  daysBetween,
  METRIC_REGISTRY,
  metricPeriods,
  type AnalyticsInput,
  type MetricPeriod,
} from '@habit/habit-engine';
import {
  ANALYTICS_GRANULARITIES,
  type AnalyticsDefinitionsResponse,
  type AnalyticsGranularity,
  type AnalyticsMetricId,
  type AnalyticsMetricsResponse,
  type AnalyticsValue,
} from '@habit/shared-types';
import { ANALYTICS_DEFAULT_DAYS, type AnalyticsMetricsQuery } from '@habit/shared-validation';
import { validationFailed } from '../../common/validation/zod-validation.pipe.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, readScheduleContext, toDbDate } from '../habits/index.js';
import { loadAnalyticsInput } from './analytics-data.js';

/**
 * Analytics policy (ADR-0055): closed periods are materialised for the last
 * `materialiseDays` local days every night (covers the longest grace period, 7 days, so a value
 * settles before it stops being refreshed); one computation spans at most `chunkDays`.
 */
export const ANALYTICS_POLICY = {
  materialiseDays: 8,
  chunkDays: 366,
  /** Interactive transaction timeout for one user's materialisation (ms). */
  transactionTimeoutMs: 60_000,
} as const;

const VERSION = new Map(METRIC_REGISTRY.map((m) => [m.id, m.version]));

/** The ids of the registry that have values at `granularity`, in registry order. */
export function metricIdsFor(granularity: AnalyticsGranularity): AnalyticsMetricId[] {
  return METRIC_REGISTRY.filter((m) => m.granularities.includes(granularity)).map((m) => m.id);
}

const key = (metricId: string, granularity: string, start: string): string =>
  `${metricId}|${granularity}|${start}`;

/** Splits periods (sorted by start) into runs whose span is at most `maxDays`. */
function chunk(periods: readonly MetricPeriod[], maxDays: number): MetricPeriod[][] {
  const sorted = [...periods].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const out: MetricPeriod[][] = [];
  for (const p of sorted) {
    const last = out.at(-1);
    if (last && daysBetween(last[0]!.start, p.end) + 1 <= maxDays) last.push(p);
    else out.push([p]);
  }
  return out;
}

/**
 * The analytics read API and the worker's materialisation (backlog P6-01, ADR-0055). Every value
 * comes from the pure registry in `@habit/habit-engine` over the caller's own rows; snapshots of
 * closed periods are a cache of those values, never a second source of truth: a stale, missing or
 * outdated snapshot is computed live instead.
 */
@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger('Analytics');

  constructor(private readonly prisma: PrismaService) {}

  definitions(): AnalyticsDefinitionsResponse {
    return {
      metrics: METRIC_REGISTRY.map((m) => ({ ...m, granularities: [...m.granularities] })),
    };
  }

  /** `GET /analytics/metrics`: values of `ids` per period of `from`..`to` (own data only). */
  async metrics(
    userId: string,
    query: AnalyticsMetricsQuery,
    options: { now?: Date } = {},
  ): Promise<AnalyticsMetricsResponse> {
    const now = options.now ?? new Date();
    const granularity = query.period;
    const ids = query.ids ?? metricIdsFor(granularity);
    const unsupported = ids.filter((id) => !metricIdsFor(granularity).includes(id));
    if (unsupported.length > 0) {
      throw validationFailed([
        {
          field: 'query.ids',
          code: 'custom',
          message: `${unsupported.join(', ')} ha${unsupported.length === 1 ? 's' : 've'} no ${granularity} values`,
        },
      ]);
    }
    return this.prisma.$transaction(
      async (tx) => {
        const context = await readScheduleContext(tx, userId, now);
        const { today } = context;
        const to = query.to ?? today;
        const from = query.from ?? addDays(to, -(ANALYTICS_DEFAULT_DAYS[granularity] - 1));
        const last = to < today ? to : today;
        const periods = from > last ? [] : metricPeriods(granularity, from, last, context);
        const stored =
          periods.length === 0
            ? []
            : await tx.analyticsSnapshot.findMany({
                where: {
                  userId,
                  granularity,
                  metricId: { in: ids },
                  periodStart: { in: periods.map((p) => toDbDate(p.start)) },
                },
              });
        const byKey = new Map(
          stored.map((r) => [key(r.metricId, r.granularity, fromDbDate(r.periodStart)), r]),
        );
        const usable = (id: AnalyticsMetricId, p: MetricPeriod) => {
          const row = byKey.get(key(id, granularity, p.start));
          return row &&
            p.end < today &&
            row.staleSince === null &&
            row.definitionVersion === VERSION.get(id) &&
            fromDbDate(row.periodEnd) === p.end
            ? row
            : undefined;
        };
        const live = periods.filter((p) => ids.some((id) => !usable(id, p)));
        const liveValues = new Map<string, AnalyticsValue>();
        for (const part of chunk(live, ANALYTICS_POLICY.chunkDays)) {
          const input = await loadAnalyticsInput(tx, userId, context, {
            from: part[0]!.start,
            to: part.at(-1)!.end < today ? part.at(-1)!.end : today,
          });
          for (const series of computeAnalytics(input, ids, part)) {
            for (const v of series.periods)
              liveValues.set(key(series.id, granularity, v.start), v.value);
          }
        }
        const computedAt = now.toISOString();
        return {
          granularity,
          from,
          to,
          today,
          timeZone: context.timeZone,
          weekStart: context.weekStart,
          calendar: context.calendar,
          metrics: ids.map((id) => {
            const def = METRIC_REGISTRY.find((m) => m.id === id)!;
            return {
              id,
              unit: def.unit,
              version: def.version,
              periods: periods.map((p) => {
                const row = usable(id, p);
                return {
                  start: p.start,
                  end: p.end,
                  closed: p.end < today,
                  source: row ? ('snapshot' as const) : ('live' as const),
                  value: row
                    ? (row.value as AnalyticsValue)
                    : (liveValues.get(key(id, granularity, p.start)) ?? null),
                  computedAt: row ? row.computedAt.toISOString() : computedAt,
                };
              }),
            };
          }),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Materialises every closed period of every granularity that ended within the last
   * `materialiseDays` local days of the user (nightly job). Idempotent; returns rows written.
   */
  async materialise(userId: string, options: { now?: Date } = {}): Promise<number> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const context = await readScheduleContext(tx, userId, now);
        const yesterday = addDays(context.today, -1);
        const since = addDays(context.today, -ANALYTICS_POLICY.materialiseDays);
        const periods = ANALYTICS_GRANULARITIES.flatMap((g) =>
          metricPeriods(g, since, yesterday, context).filter(
            (p) => p.end < context.today && p.end >= since,
          ),
        );
        return this.write(tx, userId, context, periods, now);
      },
      { timeout: ANALYTICS_POLICY.transactionTimeoutMs },
    );
  }

  /** Recomputes the user's stale snapshots (and those of an older definition). Returns rows written. */
  async recomputeStale(userId: string, options: { now?: Date } = {}): Promise<number> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const context = await readScheduleContext(tx, userId, now);
        const rows = await tx.analyticsSnapshot.findMany({
          where: { userId, staleSince: { not: null } },
          select: { granularity: true, periodStart: true, periodEnd: true },
          distinct: ['granularity', 'periodStart'],
        });
        const periods = rows
          .map((r) => ({
            granularity: r.granularity,
            start: fromDbDate(r.periodStart),
            end: fromDbDate(r.periodEnd),
          }))
          .filter((p) => p.end < context.today);
        return this.write(tx, userId, context, periods, now);
      },
      { timeout: ANALYTICS_POLICY.transactionTimeoutMs },
    );
  }

  /**
   * Computes `periods` and upserts their snapshots. An existing row is replaced only if its
   * `stale_since` is unchanged since it was read (compare-and-set): a correction committed in
   * between leaves it stale for the next sweep. New rows are inserted, duplicates skipped.
   */
  private async write(
    tx: DatabaseTransaction,
    userId: string,
    context: Awaited<ReturnType<typeof readScheduleContext>>,
    periods: readonly MetricPeriod[],
    now: Date,
  ): Promise<number> {
    if (periods.length === 0) return 0;
    const existing = await tx.analyticsSnapshot.findMany({
      where: {
        userId,
        OR: periods.map((p) => ({ granularity: p.granularity, periodStart: toDbDate(p.start) })),
      },
      select: { id: true, metricId: true, granularity: true, periodStart: true, staleSince: true },
    });
    const byKey = new Map(
      existing.map((r) => [key(r.metricId, r.granularity, fromDbDate(r.periodStart)), r]),
    );
    let written = 0;
    const creates: Prisma.AnalyticsSnapshotCreateManyInput[] = [];
    for (const granularity of ANALYTICS_GRANULARITIES) {
      const ofGranularity = periods.filter((p) => p.granularity === granularity);
      for (const part of chunk(ofGranularity, ANALYTICS_POLICY.chunkDays)) {
        const input: AnalyticsInput = await loadAnalyticsInput(tx, userId, context, {
          from: part[0]!.start,
          to: part.at(-1)!.end,
        });
        for (const series of computeAnalytics(input, metricIdsFor(granularity), part)) {
          for (const v of series.periods) {
            const data = {
              value: (v.value ?? Prisma.JsonNull) as Prisma.InputJsonValue,
              definitionVersion: VERSION.get(series.id)!,
              computedAt: now,
              periodEnd: toDbDate(v.end),
            };
            const row = byKey.get(key(series.id, granularity, v.start));
            if (row) {
              const { count } = await tx.analyticsSnapshot.updateMany({
                where: { id: row.id, staleSince: row.staleSince },
                data: { ...data, staleSince: null },
              });
              written += count;
            } else {
              creates.push({
                userId,
                metricId: series.id,
                granularity,
                periodStart: toDbDate(v.start),
                ...data,
              });
            }
          }
        }
      }
    }
    if (creates.length > 0) {
      const { count } = await tx.analyticsSnapshot.createMany({
        data: creates,
        skipDuplicates: true,
      });
      written += count;
    }
    return written;
  }

  /** Users (not deleted) after `cursor`, by id, for the nightly batches. */
  async userBatch(cursor: string | null, take: number): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: { deletedAt: null, ...(cursor === null ? {} : { id: { gt: cursor } }) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Users with stale snapshots, oldest mark first. */
  async staleUsers(take: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ user_id: string }[]>`
      SELECT "user_id" FROM "analytics_snapshots" WHERE "stale_since" IS NOT NULL
      GROUP BY "user_id" ORDER BY MIN("stale_since") LIMIT ${take}`;
    return rows.map((r) => r.user_id);
  }

  /** Logs a per-user failure without stopping the batch (identifiers only). */
  logFailure(job: string, userId: string, error: unknown): void {
    this.logger.error({
      msg: 'analytics job failed for a user',
      job,
      userId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
