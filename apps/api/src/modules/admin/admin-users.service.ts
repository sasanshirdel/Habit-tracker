import { HttpStatus, Injectable } from '@nestjs/common';
import { LIVE_PLAN_ASSIGNMENT_STATUSES } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { SESSION_IDLE_TIMEOUT_MS, SessionService } from '../identity/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import { roleHasPermission } from './admin-rbac.js';
import {
  exactUserQuery,
  maskEmail,
  stateChangeApplies,
  userStatusOf,
  utcDayOf,
  type AdminUserStateChange,
} from './admin-users.policy.js';
import type {
  AdminUserActionInput,
  AdminUserActionResponse,
  AdminUserDetailView,
  AdminUserListQuery,
  AdminUserListResponse,
  AdminUserPlanView,
  AdminUserSummaryView,
} from './admin-users.schemas.js';

type Tx = DatabaseTransaction;
type Db = Tx | PrismaService;

/** The signed-in admin acting (id, session, role as read on this request). */
export interface UsersActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

/**
 * Columns an admin user view reads — **account metadata only**. Adding a column here is a privacy
 * review (ADR-0094): no content table, no password credential, no token is ever selected.
 */
const USER_SELECT = {
  id: true,
  email: true,
  emailVerifiedAt: true,
  createdAt: true,
  suspendedAt: true,
  preference: { select: { locale: true } },
} as const satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

const notFound = () => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such account.');

/**
 * Admin user management (backlog P10-07 part 1, ADR-0094).
 *
 * - **Directory** (`users.read`): exact id / e-mail match, or the newest accounts page by page
 *   (optionally only active / suspended). Every search is audited `admin.users.searched` (how —
 *   `id` / `email` / `list` —, the status filter and the result count; never the e-mail searched).
 * - **Detail** (`users.read`): one account's metadata, audited `admin.users.viewed` in the same
 *   request before the answer is sent (a failed audit write fails the read — fail closed).
 * - **Suspend / restore** (`users.suspend`, step-up): one transaction changes `suspended_at`,
 *   revokes every open session on suspend (`admin_suspended`) and appends the audit record with
 *   before / after, the reason and the request key. A repeat changes nothing and writes nothing.
 * - **Forced sign-out** (`users.suspend`, step-up): revokes every open session
 *   (`admin_signed_out`), audited with the count; nothing to end → nothing written.
 *
 * No route reads or changes habits, check-ins, goals, tasks, journal, mood, focus, captures,
 * reviews or AI data, sets a password, or reads a password hash. A soft-deleted account (in its
 * restore window) is treated as not existing (ADR-0025). The e-mail is masked unless the actor's
 * role holds `users.email.read`.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly auditLog: AdminAuditService,
  ) {}

  async list(actor: UsersActor, query: AdminUserListQuery): Promise<AdminUserListResponse> {
    const exact = query.q === undefined ? null : exactUserQuery(query.q);
    const id: { equals?: string; lt?: string } = {
      ...(exact?.kind === 'id' ? { equals: exact.id } : {}),
      ...(query.cursor ? { lt: query.cursor } : {}),
    };
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(Object.keys(id).length > 0 ? { id } : {}),
      ...(exact?.kind === 'email' ? { email: exact.email } : {}),
      ...(query.status === 'active' ? { suspendedAt: null } : {}),
      ...(query.status === 'suspended' ? { suspendedAt: { not: null } } : {}),
    };
    const rows = await this.prisma.user.findMany({
      where,
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: USER_SELECT,
    });
    const more = rows.length > query.limit;
    const pageRows = more ? rows.slice(0, query.limit) : rows;
    const items = await this.summaries(actor, pageRows);
    await this.auditLog.record({
      action: 'admin.users.searched',
      outcome: 'success',
      actor: actorOf(actor),
      target: exact && items.length === 1 ? { type: 'user', id: items[0]!.id } : null,
      details: {
        by: exact?.kind ?? 'list',
        status: query.status ?? null,
        results: items.length,
        page: query.cursor ? 'next' : 'first',
        actorRole: actor.role,
      },
    });
    return { items, nextCursor: more ? pageRows[pageRows.length - 1]!.id : null };
  }

  async detail(actor: UsersActor, userId: string): Promise<AdminUserDetailView> {
    const view = await this.detailView(actor, this.prisma, userId);
    await this.auditLog.record({
      action: 'admin.users.viewed',
      outcome: 'success',
      actor: actorOf(actor),
      target: { type: 'user', id: userId },
      details: { via: 'directory', actorRole: actor.role },
    });
    return view;
  }

  suspend(
    actor: UsersActor,
    userId: string,
    input: AdminUserActionInput,
  ): Promise<AdminUserActionResponse> {
    return this.changeState(actor, userId, 'suspend', input);
  }

  restore(
    actor: UsersActor,
    userId: string,
    input: AdminUserActionInput,
  ): Promise<AdminUserActionResponse> {
    return this.changeState(actor, userId, 'restore', input);
  }

  async signOut(
    actor: UsersActor,
    userId: string,
    input: AdminUserActionInput,
  ): Promise<AdminUserActionResponse> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, userId);
      const now = new Date();
      const before = await activeSessionCount(tx, userId, now);
      const revoked = await this.sessions.revokeAllForUserIn(tx, userId, 'admin_signed_out', now);
      if (revoked === 0) return false; // nothing open: nothing changed, nothing audited
      await this.audit(tx, 'admin.users.signed_out', actor, userId, input, {
        details: { sessionsRevoked: revoked },
        before: { status: userStatusOf(user), activeSessions: before },
        after: { status: userStatusOf(user), activeSessions: 0 },
      });
      return true;
    });
    return { changed, user: await this.detailView(actor, this.prisma, userId) };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  private async changeState(
    actor: UsersActor,
    userId: string,
    change: AdminUserStateChange,
    input: AdminUserActionInput,
  ): Promise<AdminUserActionResponse> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const user = await this.lockUser(tx, userId);
      const status = userStatusOf(user);
      if (!stateChangeApplies(change, status)) return false; // a repeat: nothing to do
      const now = new Date();
      const sessionsBefore = await activeSessionCount(tx, userId, now);
      await tx.user.update({
        where: { id: userId },
        data: { suspendedAt: change === 'suspend' ? now : null },
        select: { id: true },
      });
      const revoked =
        change === 'suspend'
          ? await this.sessions.revokeAllForUserIn(tx, userId, 'admin_suspended', now)
          : 0;
      await this.audit(
        tx,
        change === 'suspend' ? 'admin.users.suspended' : 'admin.users.restored',
        actor,
        userId,
        input,
        {
          details: change === 'suspend' ? { sessionsRevoked: revoked } : {},
          before: { status, activeSessions: sessionsBefore },
          after: {
            status: change === 'suspend' ? 'suspended' : 'active',
            activeSessions: change === 'suspend' ? 0 : sessionsBefore,
          },
        },
      );
      return true;
    });
    return { changed, user: await this.detailView(actor, this.prisma, userId) };
  }

  /** The account row under a row lock (serialises concurrent writes); 404 when absent / deleted. */
  private async lockUser(tx: Tx, userId: string): Promise<{ suspendedAt: Date | null }> {
    const rows = await tx.$queryRaw<{ suspended_at: Date | null; deleted_at: Date | null }[]>`
      SELECT suspended_at, deleted_at FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row || row.deleted_at !== null) throw notFound();
    return { suspendedAt: row.suspended_at };
  }

  private async detailView(
    actor: UsersActor,
    db: Db,
    userId: string,
  ): Promise<AdminUserDetailView> {
    const user = await db.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: USER_SELECT,
    });
    if (!user) throw notFound();
    const [summary] = await this.summaries(actor, [user], db);
    return {
      ...summary!,
      suspendedAt: user.suspendedAt?.toISOString() ?? null,
      activeSessions: await activeSessionCount(db, userId, new Date()),
    };
  }

  private async summaries(
    actor: UsersActor,
    rows: readonly UserRow[],
    db: Db = this.prisma,
  ): Promise<AdminUserSummaryView[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const now = new Date();
    const [plans, lastUse] = await Promise.all([
      db.userPlanAssignment.findMany({
        where: {
          userId: { in: ids },
          OR: [
            { status: { in: [...LIVE_PLAN_ASSIGNMENT_STATUSES] } },
            { status: 'canceled', endsAt: { gt: now } },
          ],
        },
        orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
        select: {
          userId: true,
          status: true,
          planVersion: { select: { plan: { select: { key: true } } } },
        },
      }),
      db.userSession.groupBy({
        by: ['userId'],
        where: { userId: { in: ids } },
        _max: { lastUsedAt: true },
      }),
    ]);
    const planOf = new Map<string, AdminUserPlanView>();
    // As the lifecycle picks it: a live assignment first, else the canceled one still in force.
    for (const live of [true, false]) {
      for (const p of plans) {
        if ((p.status !== 'canceled') !== live || planOf.has(p.userId)) continue;
        planOf.set(p.userId, { key: p.planVersion.plan.key, status: p.status });
      }
    }
    const lastOf = new Map(lastUse.map((g) => [g.userId, g._max.lastUsedAt]));
    const fullEmail = roleHasPermission(actor.role, 'users.email.read');
    return rows.map((row) => ({
      id: row.id,
      email: fullEmail ? row.email : maskEmail(row.email),
      emailMasked: !fullEmail,
      emailVerified: row.emailVerifiedAt !== null,
      status: userStatusOf(row),
      createdAt: row.createdAt.toISOString(),
      locale: row.preference?.locale ?? null,
      plan: planOf.get(row.id) ?? null,
      lastActiveOn: utcDayOf(lastOf.get(row.id) ?? null),
    }));
  }

  private audit(
    tx: Tx,
    action: AdminAuditAction,
    actor: UsersActor,
    userId: string,
    input: AdminUserActionInput,
    event: { details: AdminAuditPayload; before: AdminAuditPayload; after: AdminAuditPayload },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: actorOf(actor),
        target: { type: 'user', id: userId },
        details: {
          ...event.details,
          reason: input.reason,
          attemptId: input.requestKey,
          actorRole: actor.role,
        },
        before: event.before,
        after: event.after,
      },
      tx,
    );
  }
}

function actorOf(actor: UsersActor) {
  return { type: 'admin' as const, adminId: actor.adminId, sessionId: actor.sessionId };
}

/** Open sessions of a user at `now` (as `SessionService.resolve` would accept them). */
function activeSessionCount(db: Db, userId: string, now: Date): Promise<number> {
  return db.userSession.count({
    where: {
      userId,
      revokedAt: null,
      expiresAt: { gt: now },
      lastUsedAt: { gt: new Date(now.getTime() - SESSION_IDLE_TIMEOUT_MS) },
    },
  });
}
