import { Injectable, Logger } from '@nestjs/common';
import type { ServerErrorEvent, ServerErrorRecorder } from '../../common/index.js';
import { PrismaService } from '../../database/index.js';

/** How long an error event is kept and shown (ROADMAP decision #83). */
export const SYSTEM_ERROR_RETENTION_DAYS = 30;
/** At most this many events are stored per API process per minute; the rest are only counted. */
export const SYSTEM_ERROR_MAX_PER_MINUTE = 120;
/** At most this many inserts in flight per process (a slow database must not pile them up). */
export const SYSTEM_ERROR_MAX_IN_FLIGHT = 10;
/** Expired events are pruned at most this often per process (on the next recorded error). */
export const SYSTEM_ERROR_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** The error view's time windows (hours). */
export const SYSTEM_ERROR_WINDOWS_HOURS = [1, 24, 168, 720] as const;
export type SystemErrorWindowHours = (typeof SYSTEM_ERROR_WINDOWS_HOURS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const GROUP_LIMIT = 50;

export interface SystemErrorGroup {
  readonly method: string;
  readonly route: string | null;
  readonly status: number;
  readonly code: string;
  readonly errorClass: string | null;
  readonly errorCode: string | null;
  readonly count: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

export interface SystemErrorRecent {
  readonly id: string;
  readonly occurredAt: string;
  readonly requestId: string;
  readonly method: string;
  readonly route: string | null;
  readonly status: number;
  readonly code: string;
  readonly errorClass: string | null;
  readonly errorCode: string | null;
}

/**
 * Store and read side of the admin error view (backlog P10-12 part 2, ADR-0093), table
 * `system_error_events`.
 *
 * - **Write** ({@link record}): called by the global exception filter for each unexpected 5xx with
 *   identifiers only (see `server-error-recorder.ts`). Fire-and-forget: never awaited by the
 *   request, never throws, capped at {@link SYSTEM_ERROR_MAX_PER_MINUTE} per process per minute and
 *   {@link SYSTEM_ERROR_MAX_IN_FLIGHT} concurrent inserts so an incident cannot turn into a write
 *   storm; drops are counted and logged once per minute. A failing insert (the database being the
 *   incident) is dropped silently — the structured error log still has the request.
 * - **Retention**: events older than {@link SYSTEM_ERROR_RETENTION_DAYS} days are deleted at most
 *   once an hour per process (on the next recorded error, and on admin reads) and never shown.
 * - **Read**: grouped counts per route / code / error class over a window, and the latest events.
 */
@Injectable()
export class SystemErrorEventsService implements ServerErrorRecorder {
  private readonly logger = new Logger('SystemErrorEvents');
  private windowStart = 0;
  private windowCount = 0;
  private dropped = 0;
  private inFlight = 0;
  private lastPruneAt = 0;
  /** Overridable in tests. */
  now: () => number = () => Date.now();

  constructor(private readonly prisma: PrismaService) {}

  record(event: ServerErrorEvent): void {
    const now = this.now();
    if (now - this.windowStart >= 60_000) {
      if (this.dropped > 0) {
        this.logger.warn({
          msg: 'server error events not stored (cap reached)',
          dropped: this.dropped,
        });
      }
      this.windowStart = now;
      this.windowCount = 0;
      this.dropped = 0;
    }
    if (
      this.windowCount >= SYSTEM_ERROR_MAX_PER_MINUTE ||
      this.inFlight >= SYSTEM_ERROR_MAX_IN_FLIGHT
    ) {
      this.dropped += 1;
      return;
    }
    this.windowCount += 1;
    this.inFlight += 1;
    void this.insert(event, now).finally(() => {
      this.inFlight -= 1;
    });
  }

  /** Resolves once every insert started by {@link record} has settled (tests). */
  async settled(): Promise<void> {
    while (this.inFlight > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private async insert(event: ServerErrorEvent, now: number): Promise<void> {
    try {
      await this.prisma.systemErrorEvent.create({
        data: {
          occurredAt: new Date(now),
          requestId: event.requestId,
          method: event.method,
          route: event.route,
          status: event.status,
          code: event.code,
          errorClass: event.errorClass,
          errorCode: event.errorCode,
        },
      });
      await this.pruneIfDue(now);
    } catch {
      // Best-effort: the database may be the incident. The error log line has the request.
    }
  }

  /** Deletes expired events when the last prune is older than the interval. */
  async pruneIfDue(now = this.now()): Promise<number> {
    if (now - this.lastPruneAt < SYSTEM_ERROR_PRUNE_INTERVAL_MS) return 0;
    this.lastPruneAt = now;
    const { count } = await this.prisma.systemErrorEvent.deleteMany({
      where: { occurredAt: { lt: retentionStart(now) } },
    });
    return count;
  }

  /** Events grouped by route / method / status / code / error class within the last `hours`. */
  async groups(
    hours: SystemErrorWindowHours,
  ): Promise<{ total: number; groups: SystemErrorGroup[] }> {
    const now = this.now();
    await this.pruneIfDue(now).catch(() => 0);
    const where = { occurredAt: { gte: windowStart(now, hours) } };
    const [total, rows] = await Promise.all([
      this.prisma.systemErrorEvent.count({ where }),
      this.prisma.systemErrorEvent.groupBy({
        by: ['method', 'route', 'status', 'code', 'errorClass', 'errorCode'],
        where,
        _count: { _all: true },
        _min: { occurredAt: true },
        _max: { occurredAt: true },
        orderBy: [{ _count: { id: 'desc' } }, { _max: { occurredAt: 'desc' } }],
        take: GROUP_LIMIT,
      }),
    ]);
    return {
      total,
      groups: rows.map((r) => ({
        method: r.method,
        route: r.route,
        status: r.status,
        code: r.code,
        errorClass: r.errorClass,
        errorCode: r.errorCode,
        count: r._count._all,
        firstSeenAt: (r._min.occurredAt ?? new Date(now)).toISOString(),
        lastSeenAt: (r._max.occurredAt ?? new Date(now)).toISOString(),
      })),
    };
  }

  /** The latest `limit` events within the retention period, newest first. */
  async recent(limit: number): Promise<SystemErrorRecent[]> {
    const rows = await this.prisma.systemErrorEvent.findMany({
      where: { occurredAt: { gte: retentionStart(this.now()) } },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map((r) => ({
      id: r.id,
      occurredAt: r.occurredAt.toISOString(),
      requestId: r.requestId,
      method: r.method,
      route: r.route,
      status: r.status,
      code: r.code,
      errorClass: r.errorClass,
      errorCode: r.errorCode,
    }));
  }
}

function retentionStart(now: number): Date {
  return new Date(now - SYSTEM_ERROR_RETENTION_DAYS * DAY_MS);
}

function windowStart(now: number, hours: SystemErrorWindowHours): Date {
  return new Date(now - Math.min(hours * 60 * 60 * 1000, SYSTEM_ERROR_RETENTION_DAYS * DAY_MS));
}
