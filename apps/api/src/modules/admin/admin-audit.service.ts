import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordAdminAudit, type AdminAuditEventInput } from './admin-audit.js';
import type {
  AdminAuditEventResponse,
  AdminAuditListQuery,
  AdminAuditListResponse,
} from './admin.schemas.js';

type Tx = Prisma.TransactionClient;

const cursorSchema = z.strictObject({ seq: z.string().regex(/^\d{1,19}$/) });

const ROW_SELECT = {
  id: true,
  seq: true,
  occurredAt: true,
  action: true,
  outcome: true,
  actorType: true,
  actorAdminId: true,
  actorLabel: true,
  actorSessionId: true,
  targetAdminId: true,
  targetType: true,
  targetId: true,
  host: true,
  requestId: true,
  ipPrefix: true,
  userAgent: true,
  details: true,
  before: true,
  after: true,
  hash: true,
} as const satisfies Prisma.AdminAuditEventSelect;

type Row = Prisma.AdminAuditEventGetPayload<{ select: typeof ROW_SELECT }>;

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * The admin audit log (backlog P10-05, ADR-0087): the one service every admin controller and
 * service writes through, the viewer's query, and the hash-chain check.
 *
 * - `record` appends one event — inside the caller's transaction when given one (then it commits
 *   or rolls back with the change it describes), otherwise on its own. Request context and the
 *   redaction guard are applied by {@link recordAdminAudit}.
 * - `recordBestEffort` is for refusals answered with an error anyway (a denied permission): a
 *   failed write is logged and never turns the refusal into a 500 or an allowance.
 * - `list` serves `GET /api/v1/admin/audit-events` (newest first by `seq`, keyset cursor).
 * - `chainBreak` returns the `seq` of the first record whose hash link does not verify, or `null`.
 */
@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger('AdminAudit');

  constructor(private readonly prisma: PrismaService) {}

  async record(event: AdminAuditEventInput, tx?: Tx): Promise<void> {
    await recordAdminAudit(tx ?? this.prisma, event);
  }

  async recordBestEffort(event: AdminAuditEventInput): Promise<void> {
    try {
      await recordAdminAudit(this.prisma, event);
    } catch (error) {
      this.logger.error({
        msg: 'admin audit write failed',
        action: event.action,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  async list(query: AdminAuditListQuery): Promise<AdminAuditListResponse> {
    const where: Prisma.AdminAuditEventWhereInput = {};
    if (query.actorAdminId) where.actorAdminId = query.actorAdminId;
    if (query.action) where.action = query.action;
    if (query.outcome) where.outcome = query.outcome;
    if (query.targetType) {
      if (query.targetType === 'admin_identity') {
        // Records from before P10-05 name admin targets only in `target_admin_id`.
        if (query.targetId) where.targetAdminId = query.targetId;
        else where.targetAdminId = { not: null };
      } else {
        where.targetType = query.targetType;
        if (query.targetId) where.targetId = query.targetId;
      }
    }
    if (query.from || query.to) {
      where.occurredAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lt: new Date(query.to) } : {}),
      };
    }
    if (query.cursor) {
      const { seq } = decodeCursor(query.cursor, cursorSchema);
      where.seq = { lt: BigInt(seq) };
    }
    const rows = await this.prisma.adminAuditEvent.findMany({
      where,
      select: ROW_SELECT,
      orderBy: { seq: 'desc' },
      take: query.limit + 1,
    });
    const page = paginate(rows, query.limit, (last) => ({ seq: last.seq.toString() }));
    return { data: page.data.map(toResponse), page: page.page };
  }

  async chainBreak(): Promise<bigint | null> {
    const [row] = await this.prisma.$queryRaw<{ seq: bigint | null }[]>`
      SELECT admin_audit_events_chain_break() AS seq`;
    return row?.seq ?? null;
  }
}

function toResponse(row: Row): AdminAuditEventResponse {
  const targetType = row.targetType ?? (row.targetAdminId ? 'admin_identity' : null);
  const targetId = row.targetId ?? row.targetAdminId;
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    action: row.action,
    outcome: row.outcome,
    actor: {
      type: row.actorType,
      adminId: row.actorAdminId,
      label: row.actorLabel,
      sessionId: row.actorSessionId,
    },
    target: targetType && targetId ? { type: targetType, id: targetId } : null,
    request: {
      id: row.requestId,
      ipPrefix: row.ipPrefix,
      userAgent: row.userAgent,
      host: row.host,
    },
    details: asObject(row.details) ?? {},
    before: asObject(row.before),
    after: asObject(row.after),
    chained: row.hash !== null,
  };
}
