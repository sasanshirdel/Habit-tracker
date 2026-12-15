import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { z } from 'zod';
import {
  currentRequestContext,
  ipNetworkPrefix,
  isSecuritySignalType,
  signalDetailOf,
  type SecuritySignal,
  type SecuritySignalRecorder,
  type SecuritySignalType,
} from '../../common/index.js';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';

/** How long signal rows are kept and shown (ROADMAP decision #89 (2), interim). */
export const SECURITY_SIGNAL_RETENTION_DAYS = 90;
/** Counts are written at most once per this interval per API process (one INSERT statement). */
export const SECURITY_SIGNAL_FLUSH_INTERVAL_MS = 60_000;
/**
 * At most this many distinct (type, detail, network prefix) buckets per window and process; a new
 * key beyond it is counted in its type's bucket without a prefix, so counts stay right while the
 * rows written per flush stay bounded (an address-spraying flood cannot become a write storm).
 */
export const SECURITY_SIGNAL_MAX_BUCKETS = 200;
/** Rows deleted per statement by the retention purge. */
export const SECURITY_SIGNAL_PURGE_BATCH = 1_000;

const DAY_MS = 24 * 60 * 60 * 1000;

interface Bucket {
  readonly type: SecuritySignalType;
  readonly detail: string | null;
  readonly ipPrefix: string | null;
  count: number;
  first: number;
  last: number;
}

/**
 * Write side of security monitoring (backlog P10-13 part 1, ADR-0099), table
 * `security_signal_events`.
 *
 * - **Record** ({@link record}): called by the rate limiter and customer sign-in through the
 *   platform token `SECURITY_SIGNAL_RECORDER`. Synchronous and in memory only: the signal's type,
 *   its identifier-like detail and the client's network prefix (the full address is never kept) are
 *   counted in a bucket. Never throws, never touches the database on the request path.
 * - **Flush** ({@link flush}): at most once per {@link SECURITY_SIGNAL_FLUSH_INTERVAL_MS} (timer,
 *   and on shutdown) the buckets are written as one `createMany`; at most
 *   {@link SECURITY_SIGNAL_MAX_BUCKETS} + one per type rows per flush. A failed write (the
 *   database may be the incident) drops that window's counts and logs the number dropped.
 * - **Retention**: the daily job {@link SECURITY_SIGNAL_PURGE_JOB} deletes rows older than
 *   {@link SECURITY_SIGNAL_RETENTION_DAYS} days; the admin view never shows older rows.
 */
@Injectable()
export class SecuritySignalsService implements SecuritySignalRecorder, OnModuleDestroy {
  private readonly logger = new Logger('SecuritySignals');
  private buckets = new Map<string, Bucket>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<number> | undefined;
  /** Overridable in tests. */
  now: () => number = () => Date.now();

  constructor(private readonly prisma: PrismaService) {}

  record(signal: SecuritySignal): void {
    try {
      if (!isSecuritySignalType(signal.type)) return;
      const detail = signalDetailOf(signal.detail);
      let ipPrefix = ipNetworkPrefix(signal.ip ?? currentRequestContext()?.client?.ip ?? null);
      let key = bucketKey(signal.type, detail, ipPrefix);
      if (!this.buckets.has(key) && this.buckets.size >= SECURITY_SIGNAL_MAX_BUCKETS) {
        ipPrefix = null;
        key = bucketKey(signal.type, detail, null);
      }
      const now = this.now();
      const bucket = this.buckets.get(key);
      if (bucket) {
        bucket.count += 1;
        bucket.last = now;
      } else {
        this.buckets.set(key, {
          type: signal.type,
          detail,
          ipPrefix,
          count: 1,
          first: now,
          last: now,
        });
      }
      this.schedule();
    } catch {
      // Monitoring must never change a response.
    }
  }

  /** Signals counted but not written yet (tests, diagnostics). */
  pending(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) total += bucket.count;
    return total;
  }

  /** Writes the counted buckets now; resolves to the number of rows written (0 on failure). */
  async flush(): Promise<number> {
    if (this.flushing) await this.flushing.catch(() => 0);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.buckets.size === 0) return 0;
    const batch = [...this.buckets.values()];
    this.buckets = new Map();
    this.flushing = this.write(batch);
    try {
      return await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush().catch(() => 0);
  }

  /** Deletes rows older than the retention period in batches; returns the rows deleted. */
  async purgeExpired(
    now = this.now(),
    batchSize: number = SECURITY_SIGNAL_PURGE_BATCH,
  ): Promise<number> {
    const where = { firstSeenAt: { lt: securitySignalRetentionStart(now) } };
    let total = 0;
    for (;;) {
      const ids = await this.prisma.securitySignalEvent.findMany({
        where,
        orderBy: { firstSeenAt: 'asc' },
        take: batchSize,
        select: { id: true },
      });
      if (ids.length === 0) break;
      const { count } = await this.prisma.securitySignalEvent.deleteMany({
        where: { id: { in: ids.map((r) => r.id) }, ...where },
      });
      total += count;
      if (ids.length < batchSize) break;
    }
    this.logger.log({ msg: 'security signal retention purge', deleted: total });
    return total;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => 0);
    }, SECURITY_SIGNAL_FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  private async write(batch: readonly Bucket[]): Promise<number> {
    try {
      const { count } = await this.prisma.securitySignalEvent.createMany({
        data: batch.map((b) => ({
          firstSeenAt: new Date(b.first),
          lastSeenAt: new Date(b.last),
          type: b.type,
          detail: b.detail,
          ipPrefix: b.ipPrefix,
          count: b.count,
        })),
      });
      return count;
    } catch (error) {
      this.logger.warn({
        msg: 'security signals not stored',
        dropped: batch.reduce((sum, b) => sum + b.count, 0),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return 0;
    }
  }
}

function bucketKey(type: string, detail: string | null, ipPrefix: string | null): string {
  return `${type}|${detail ?? ''}|${ipPrefix ?? ''}`;
}

/** The oldest window start the store keeps and the admin view shows. */
export function securitySignalRetentionStart(now: number): Date {
  return new Date(now - SECURITY_SIGNAL_RETENTION_DAYS * DAY_MS);
}

/** Worker job for the retention purge. No payload; idempotent. */
export const SECURITY_SIGNAL_PURGE_JOB = defineJob({
  name: 'system.security-signals-purge',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/** Daily at 23:50 UTC (03:20 Tehran), after the identity clean-up — nothing depends on the order. */
export const SECURITY_SIGNAL_PURGE_SCHEDULE = defineSchedule({
  id: 'system.security-signals-purge-daily',
  job: SECURITY_SIGNAL_PURGE_JOB,
  cron: '50 23 * * *',
  payload: {},
  description: 'Delete security signal rows older than 90 days (ADR-0099).',
});

/** Worker handler for `system.security-signals-purge`. */
@Injectable()
export class SecuritySignalsPurgeHandler {
  readonly definition = SECURITY_SIGNAL_PURGE_JOB;

  constructor(private readonly signals: SecuritySignalsService) {}

  /** The payload is empty (`{}`); nothing to read from it. */
  async handle(): Promise<void> {
    await this.signals.purgeExpired();
  }
}

/** Every recurring job of the system module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const SYSTEM_SCHEDULES = [SECURITY_SIGNAL_PURGE_SCHEDULE] as const;
