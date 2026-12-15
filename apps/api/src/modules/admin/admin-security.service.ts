import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  SECURITY_SIGNAL_FLUSH_INTERVAL_MS,
  SECURITY_SIGNAL_RETENTION_DAYS,
  securitySignalRetentionStart,
} from '../system/index.js';
import type { AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  ADMIN_SECURITY_AUDIT_ACTIONS,
  ADMIN_SECURITY_EVENT_TYPES,
  SECURITY_FLAG_WINDOW_MINUTES,
  adminSecurityTypeOf,
  auditSourcesOf,
  emptySecurityCounts,
  isAdminSecurityEventType,
  securityDetailOf,
  securityFlags,
  type AdminSecurityEventType,
  type SecurityEventType,
} from './admin-security.policy.js';
import type {
  AdminAuditChainResponse,
  AdminSecurityEventItem,
  AdminSecurityEventsQuery,
  AdminSecurityEventsResponse,
  AdminSecurityOverviewResponse,
} from './admin-security.schemas.js';

type Tx = Prisma.TransactionClient;

export interface SecurityViewer {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The admin security view (backlog P10-13 part 1, ADR-0099): read-only, `security.read`.
 *
 * - **Overview**: counts per event type over the last 15 minutes, 24 hours and 7 days, and the
 *   threshold flags of the 15-minute window (view only — no external alerting).
 * - **Events**: the latest admin security events (straight from the hash-chained admin audit log,
 *   linked by id and `seq`) and aggregated customer signals, newest first, filtered by type,
 *   source and window (≤ 90 days, the signal retention).
 * - **Audit chain**: runs `admin_audit_events_chain_break()` on demand and returns whether the
 *   chain verifies plus the head `seq` and hash (for anchoring outside the database).
 *
 * Every read is audited (`admin.security.viewed`) **in the same transaction** as the reads, so a
 * read that could not be recorded returns nothing.
 */
@Injectable()
export class AdminSecurityService {
  /** Overridable in tests. */
  now: () => number = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
  ) {}

  async overview(viewer: SecurityViewer): Promise<AdminSecurityOverviewResponse> {
    const now = this.now();
    return this.prisma.$transaction(async (tx) => {
      const [last15m, last24h, last7d] = await Promise.all([
        this.counts(tx, new Date(now - SECURITY_FLAG_WINDOW_MINUTES * MINUTE_MS)),
        this.counts(tx, new Date(now - 24 * HOUR_MS)),
        this.counts(tx, new Date(now - 168 * HOUR_MS)),
      ]);
      const flags = securityFlags(last15m);
      await this.audit(tx, viewer, { view: 'overview', flags: flags.length });
      return {
        generatedAt: new Date(now).toISOString(),
        retentionDays: SECURITY_SIGNAL_RETENTION_DAYS,
        counts: { last15m, last24h, last7d },
        flags,
        signalDelaySeconds: SECURITY_SIGNAL_FLUSH_INTERVAL_MS / 1000,
      };
    });
  }

  async events(
    viewer: SecurityViewer,
    query: AdminSecurityEventsQuery,
  ): Promise<AdminSecurityEventsResponse> {
    const now = this.now();
    const since = new Date(
      Math.max(now - query.hours * HOUR_MS, securitySignalRetentionStart(now).getTime()),
    );
    const adminTypes: AdminSecurityEventType[] = query.type
      ? isAdminSecurityEventType(query.type)
        ? [query.type]
        : []
      : query.source === 'customer'
        ? []
        : ADMIN_SECURITY_EVENT_TYPES;
    const wantSignals =
      query.source !== 'admin' &&
      (query.type === undefined || !isAdminSecurityEventType(query.type));
    return this.prisma.$transaction(async (tx) => {
      const [auditRows, signalRows] = await Promise.all([
        adminTypes.length === 0
          ? Promise.resolve([])
          : tx.adminAuditEvent.findMany({
              where: { occurredAt: { gte: since }, OR: auditSourcesOf(adminTypes) },
              orderBy: { seq: 'desc' },
              take: query.limit,
              select: {
                id: true,
                seq: true,
                occurredAt: true,
                action: true,
                outcome: true,
                actorAdminId: true,
                targetAdminId: true,
                ipPrefix: true,
                details: true,
              },
            }),
        wantSignals
          ? tx.securitySignalEvent.findMany({
              where: {
                lastSeenAt: { gte: since },
                ...(query.type ? { type: query.type } : {}),
              },
              orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
              take: query.limit,
            })
          : Promise.resolve([]),
      ]);
      const items: AdminSecurityEventItem[] = [];
      for (const row of auditRows) {
        const type = adminSecurityTypeOf(row.action, row.outcome);
        if (type === null) continue;
        items.push({
          source: 'admin',
          id: row.id,
          type,
          occurredAt: row.occurredAt.toISOString(),
          count: 1,
          ipPrefix: row.ipPrefix,
          auditEventId: row.id,
          auditSeq: row.seq.toString(),
          actorAdminId: row.actorAdminId,
          targetAdminId: row.targetAdminId,
          ...securityDetailOf(row.details),
        });
      }
      for (const row of signalRows) {
        items.push({
          source: 'customer',
          id: row.id,
          type: row.type as SecurityEventType,
          occurredAt: row.lastSeenAt.toISOString(),
          firstSeenAt: row.firstSeenAt.toISOString(),
          count: row.count,
          ipPrefix: row.ipPrefix,
          detail: row.detail,
        });
      }
      items.sort((a, b) =>
        a.occurredAt === b.occurredAt
          ? b.id.localeCompare(a.id)
          : b.occurredAt.localeCompare(a.occurredAt),
      );
      const page = items.slice(0, query.limit);
      await this.audit(tx, viewer, {
        view: 'events',
        hours: query.hours,
        type: query.type ?? null,
        source: query.source ?? null,
        results: page.length,
      });
      return { hours: query.hours, retentionDays: SECURITY_SIGNAL_RETENTION_DAYS, items: page };
    });
  }

  async auditChain(viewer: SecurityViewer): Promise<AdminAuditChainResponse> {
    return this.prisma.$transaction(async (tx) => {
      // Recorded first, so the verification covers the record of this very check as well.
      await this.audit(tx, viewer, { view: 'audit_chain' });
      const [[broken], records, head] = await Promise.all([
        tx.$queryRaw<{ seq: bigint | null }[]>`SELECT admin_audit_events_chain_break() AS seq`,
        tx.adminAuditEvent.count(),
        tx.adminAuditEvent.findFirst({
          where: { hash: { not: null } },
          orderBy: { seq: 'desc' },
          select: { seq: true, hash: true },
        }),
      ]);
      const firstBroken = broken?.seq ?? null;
      return {
        verifiedAt: new Date(this.now()).toISOString(),
        intact: firstBroken === null,
        firstBrokenSeq: firstBroken === null ? null : firstBroken.toString(),
        records,
        headSeq: head ? head.seq.toString() : null,
        headHash: head?.hash ? Buffer.from(head.hash).toString('hex') : null,
      };
    });
  }

  /** Counts per type since `since`: admin types from the audit log, customer signals summed. */
  private async counts(tx: Tx, since: Date): Promise<Record<SecurityEventType, number>> {
    const counts = emptySecurityCounts();
    const [audit, signals] = await Promise.all([
      tx.adminAuditEvent.groupBy({
        by: ['action', 'outcome'],
        where: { occurredAt: { gte: since }, action: { in: [...ADMIN_SECURITY_AUDIT_ACTIONS] } },
        _count: { _all: true },
      }),
      tx.securitySignalEvent.groupBy({
        by: ['type'],
        where: { lastSeenAt: { gte: since } },
        _sum: { count: true },
      }),
    ]);
    for (const row of audit) {
      const type = adminSecurityTypeOf(row.action, row.outcome);
      if (type) counts[type] += row._count._all;
    }
    for (const row of signals) {
      if (Object.hasOwn(counts, row.type)) {
        counts[row.type as SecurityEventType] += row._sum.count ?? 0;
      }
    }
    return counts;
  }

  private async audit(tx: Tx, viewer: SecurityViewer, details: AdminAuditPayload): Promise<void> {
    await this.auditLog.record(
      {
        action: 'admin.security.viewed',
        outcome: 'success',
        actor: { type: 'admin', adminId: viewer.adminId, sessionId: viewer.sessionId },
        details: { ...details, actorRole: viewer.role },
      },
      tx,
    );
  }
}
