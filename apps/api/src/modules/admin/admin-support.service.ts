import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { statusAfterAdminReply, statusOf } from '../support/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import { roleHasPermission } from './admin-rbac.js';
import { adminTicketSummary, adminTicketView, ticketAuditState } from './admin-support.policy.js';
import type {
  AdminSupportAssignInput,
  AdminSupportListQuery,
  AdminSupportListResponse,
  AdminSupportReplyInput,
  AdminSupportStatusInput,
  AdminSupportTicketView,
  AdminSupportWriteResponse,
} from './admin-support.schemas.js';

type Tx = Prisma.TransactionClient;

export interface SupportActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

const TICKET_SELECT = {
  id: true,
  userId: true,
  category: true,
  subject: true,
  status: true,
  assignedAdminId: true,
  createdAt: true,
  lastMessageAt: true,
  user: { select: { email: true } },
} as const;

const MESSAGE_SELECT = {
  id: true,
  authorType: true,
  authorAdminId: true,
  body: true,
  createdAt: true,
} as const;

/** Tickets of accounts in their deletion grace period are treated as not existing (ADR-0025). */
const LIVE_OWNER = { user: { deletedAt: null } } as const;

interface LockedTicket {
  readonly status: string;
  readonly assignedAdminId: string | null;
  readonly userId: string;
}

/**
 * Support ticket administration (backlog P10-11 part 1, ADR-0098). The controller has checked
 * the permission: `support.tickets.read` for the queue and a thread, `support.tickets.reply` for
 * replies, status changes and assignment (Support Admin, Super Admin, Owner).
 *
 * - **Reads are audited** in the same transaction as the read (`admin.support.tickets_listed`,
 *   `admin.support.ticket_viewed`): a ticket is customer data. The e-mail is masked unless the
 *   role holds `users.email.read`.
 * - **Writes** run under the ticket's row lock in one transaction with their audit record
 *   (`admin.support.replied | status_changed | assigned`; before / after = status and assignee;
 *   never the message text or subject). A retry with the same `requestKey` finds its success
 *   record and answers `changed: false`. A reply to a `closed` ticket is refused (409, audited).
 * - **Scope**: only the ticket and its thread. Nothing here reads the customer's habits, journal,
 *   AI conversations or any other record (ROADMAP decision #84 Q5 / #88).
 */
@Injectable()
export class AdminSupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
  ) {}

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────

  async list(actor: SupportActor, query: AdminSupportListQuery): Promise<AdminSupportListResponse> {
    const viewer = viewerOf(actor);
    return this.prisma.$transaction(async (tx) => {
      const where: Prisma.SupportTicketWhereInput = {
        ...LIVE_OWNER,
        ...(query.status ? { status: query.status } : {}),
        ...(query.assigned === 'me' ? { assignedAdminId: actor.adminId } : {}),
        ...(query.assigned === 'unassigned' ? { assignedAdminId: null } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      };
      const rows = await tx.supportTicket.findMany({
        where,
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        select: TICKET_SELECT,
      });
      const more = rows.length > query.limit;
      const page = more ? rows.slice(0, query.limit) : rows;
      await this.auditLog.record(
        {
          action: 'admin.support.tickets_listed',
          outcome: 'success',
          actor: actorOf(actor),
          details: {
            status: query.status ?? null,
            assigned: query.assigned ?? null,
            results: page.length,
            page: query.cursor ? 'next' : 'first',
            fullEmail: viewer.fullEmail,
            actorRole: actor.role,
          },
        },
        tx,
      );
      return {
        items: page.map((row) => adminTicketSummary(row, viewer)),
        nextCursor: more ? page[page.length - 1]!.id : null,
      };
    });
  }

  async ticket(actor: SupportActor, ticketId: string): Promise<AdminSupportTicketView> {
    return this.prisma.$transaction(async (tx) => {
      const view = await this.view(tx, actor, ticketId);
      await this.auditLog.record(
        {
          action: 'admin.support.ticket_viewed',
          outcome: 'success',
          actor: actorOf(actor),
          target: { type: 'support_ticket', id: ticketId },
          details: {
            userId: view.userId,
            messages: view.messages.length,
            fullEmail: !view.emailMasked,
            actorRole: actor.role,
          },
        },
        tx,
      );
      return view;
    });
  }

  // ── Writes ──────────────────────────────────────────────────────────────────────────────────

  async reply(
    actor: SupportActor,
    ticketId: string,
    input: AdminSupportReplyInput,
  ): Promise<AdminSupportWriteResponse> {
    const state: { refusal: 'ticket_closed' | 'request_key_reused' | null; userId: string | null } =
      { refusal: null, userId: null };
    const result = await this.locked(
      'admin.support.replied',
      ticketId,
      input.requestKey,
      async (tx, before) => {
        state.userId = before.userId;
        const used = await tx.supportMessage.findUnique({
          where: { requestKey: input.requestKey },
          select: { id: true },
        });
        if (used) {
          state.refusal = 'request_key_reused';
          return false;
        }
        const next = statusAfterAdminReply(before.status);
        if (next === null) {
          state.refusal = 'ticket_closed';
          return false;
        }
        const now = new Date();
        await tx.supportMessage.create({
          data: {
            ticketId,
            userId: before.userId,
            authorType: 'admin',
            authorAdminId: actor.adminId,
            body: input.message,
            requestKey: input.requestKey,
            createdAt: now,
          },
          select: { id: true },
        });
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { status: next, lastMessageAt: now },
          select: { id: true },
        });
        await this.audit(tx, 'admin.support.replied', actor, ticketId, {
          details: { attemptId: input.requestKey, userId: before.userId, changed: true },
          before: ticketAuditState(before),
          after: ticketAuditState({ status: next, assignedAdminId: before.assignedAdminId }),
        });
        return true;
      },
    );
    if (state.refusal) {
      await this.refused(
        'admin.support.replied',
        actor,
        ticketId,
        state.refusal,
        input.requestKey,
        {
          userId: state.userId,
        },
      );
      throw conflict(
        state.refusal === 'ticket_closed'
          ? 'The ticket is closed; reopen it before replying.'
          : 'This request key was already used; make a new one.',
        state.refusal,
      );
    }
    return this.respond(actor, ticketId, result);
  }

  async setStatus(
    actor: SupportActor,
    ticketId: string,
    input: AdminSupportStatusInput,
  ): Promise<AdminSupportWriteResponse> {
    const result = await this.locked(
      'admin.support.status_changed',
      ticketId,
      input.requestKey,
      async (tx, before) => {
        if (statusOf(before.status) === input.status) return false; // already there
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { status: input.status },
          select: { id: true },
        });
        await this.audit(tx, 'admin.support.status_changed', actor, ticketId, {
          details: { attemptId: input.requestKey, userId: before.userId, changed: true },
          before: ticketAuditState(before),
          after: ticketAuditState({
            status: input.status,
            assignedAdminId: before.assignedAdminId,
          }),
        });
        return true;
      },
    );
    return this.respond(actor, ticketId, result);
  }

  async assign(
    actor: SupportActor,
    ticketId: string,
    input: AdminSupportAssignInput,
  ): Promise<AdminSupportWriteResponse> {
    const assignee = input.to === 'me' ? actor.adminId : null;
    const result = await this.locked(
      'admin.support.assigned',
      ticketId,
      input.requestKey,
      async (tx, before) => {
        if (before.assignedAdminId === assignee) return false; // already so
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { assignedAdminId: assignee },
          select: { id: true },
        });
        await this.audit(tx, 'admin.support.assigned', actor, ticketId, {
          details: {
            attemptId: input.requestKey,
            userId: before.userId,
            to: input.to,
            changed: true,
          },
          before: ticketAuditState(before),
          after: ticketAuditState({ status: before.status, assignedAdminId: assignee }),
        });
        return true;
      },
    );
    return this.respond(actor, ticketId, result);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Locks the ticket row (404 when it does not exist or its owner is being deleted), then runs
   * `work` in the same transaction — unless `requestKey` already wrote its success record for
   * `action` on this ticket: then nothing runs and the answer is `false` (unchanged).
   */
  private locked(
    action: AdminAuditAction,
    ticketId: string,
    requestKey: string,
    work: (tx: Tx, before: LockedTicket) => Promise<boolean>,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { status: string; assigned_admin_id: string | null; user_id: string }[]
      >`
        SELECT t.status, t.assigned_admin_id::text AS assigned_admin_id, t.user_id::text AS user_id
          FROM support_tickets t JOIN users u ON u.id = t.user_id
         WHERE t.id = ${ticketId}::uuid AND u.deleted_at IS NULL
           FOR UPDATE OF t`;
      const row = rows[0];
      if (!row) throw notFound();
      const replayed = await tx.$queryRaw<{ seq: bigint }[]>`
        SELECT seq FROM admin_audit_events
         WHERE action = ${action} AND outcome = 'success' AND target_id = ${ticketId}
           AND details ->> 'attemptId' = ${requestKey}
         ORDER BY seq LIMIT 1`;
      if (replayed.length > 0) return false;
      return work(tx, {
        status: row.status,
        assignedAdminId: row.assigned_admin_id,
        userId: row.user_id,
      });
    });
  }

  private async respond(
    actor: SupportActor,
    ticketId: string,
    changed: boolean,
  ): Promise<AdminSupportWriteResponse> {
    return { changed, ticket: await this.view(this.prisma, actor, ticketId) };
  }

  private async view(
    db: Tx | PrismaService,
    actor: SupportActor,
    ticketId: string,
  ): Promise<AdminSupportTicketView> {
    const row = await db.supportTicket.findFirst({
      where: { id: ticketId, ...LIVE_OWNER },
      select: { ...TICKET_SELECT, messages: { select: MESSAGE_SELECT } },
    });
    if (!row) throw notFound();
    return adminTicketView(row, viewerOf(actor));
  }

  private audit(
    tx: Tx,
    action: AdminAuditAction,
    actor: SupportActor,
    ticketId: string,
    event: { details: AdminAuditPayload; before: AdminAuditPayload; after: AdminAuditPayload },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: actorOf(actor),
        target: { type: 'support_ticket', id: ticketId },
        details: { ...event.details, actorRole: actor.role },
        before: event.before,
        after: event.after,
      },
      tx,
    );
  }

  private refused(
    action: AdminAuditAction,
    actor: SupportActor,
    ticketId: string,
    refusal: string,
    requestKey: string,
    extra: AdminAuditPayload = {},
  ): Promise<void> {
    return this.auditLog.recordBestEffort({
      action,
      outcome: 'refused',
      actor: actorOf(actor),
      target: { type: 'support_ticket', id: ticketId },
      details: { ...extra, refusal, attemptId: requestKey, actorRole: actor.role },
    });
  }
}

function viewerOf(actor: SupportActor): { adminId: string; fullEmail: boolean } {
  return { adminId: actor.adminId, fullEmail: roleHasPermission(actor.role, 'users.email.read') };
}

function actorOf(actor: SupportActor) {
  return { type: 'admin' as const, adminId: actor.adminId, sessionId: actor.sessionId };
}

function notFound(): ApiException {
  return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such support ticket.');
}

function conflict(message: string, reason: string): ApiException {
  return new ApiException(HttpStatus.CONFLICT, 'CONFLICT', message, { reason });
}
