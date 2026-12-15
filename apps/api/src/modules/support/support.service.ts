import { HttpStatus, Injectable } from '@nestjs/common';
import type { SupportTicketList, SupportTicketView } from '@habit/shared-types';
import {
  SUPPORT_LIMITS,
  type SupportReplyRequest,
  type SupportTicketCreateRequest,
} from '@habit/shared-validation';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { customerTicketView, statusAfterCustomerReply, ticketSummary } from './support.policy.js';

const TICKET_SELECT = {
  id: true,
  category: true,
  subject: true,
  status: true,
  createdAt: true,
  lastMessageAt: true,
} as const;

const MESSAGE_SELECT = { id: true, authorType: true, body: true, createdAt: true } as const;

/**
 * Customer side of support tickets (backlog P10-11 part 1, ADR-0098). Every query is scoped to
 * the signed-in user: another user's ticket answers 404 exactly like a missing one. Message text
 * is never logged. A ticket gives support staff no access to the user's other data.
 *
 * - **Create**: one transaction writes the ticket and its first message. The client's
 *   `requestKey` makes a retry answer the same ticket (unique key; a concurrent duplicate is
 *   caught by the unique index and answered the same way).
 * - **Reply**: under the ticket's row lock; a non-final ticket goes back to `open`; `closed` is
 *   final (409 `CONFLICT`). A retry with the same `requestKey` answers the ticket unchanged.
 */
@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string): Promise<SupportTicketList> {
    const rows = await this.prisma.supportTicket.findMany({
      where: { userId },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: SUPPORT_LIMITS.customerListMax,
      select: TICKET_SELECT,
    });
    return { items: rows.map(ticketSummary) };
  }

  async get(userId: string, ticketId: string): Promise<SupportTicketView> {
    return this.view(this.prisma, userId, ticketId);
  }

  async create(userId: string, input: SupportTicketCreateRequest): Promise<SupportTicketView> {
    const replay = await this.replayedTicket(userId, input.requestKey);
    if (replay) return replay;
    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const ticket = await tx.supportTicket.create({
          data: {
            userId,
            category: input.category,
            subject: input.subject,
            requestKey: input.requestKey,
            lastMessageAt: now,
          },
          select: { id: true },
        });
        await tx.supportMessage.create({
          data: {
            ticketId: ticket.id,
            userId,
            authorType: 'user',
            body: input.message,
            requestKey: input.requestKey,
            createdAt: now,
          },
          select: { id: true },
        });
        return ticket.id;
      });
      return this.view(this.prisma, userId, id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const again = await this.replayedTicket(userId, input.requestKey);
        if (again) return again;
        throw keyReused();
      }
      throw error;
    }
  }

  async reply(
    userId: string,
    ticketId: string,
    input: SupportReplyRequest,
  ): Promise<SupportTicketView> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM support_tickets
         WHERE id = ${ticketId}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
      const current = locked[0];
      if (!current) throw notFound();
      const existing = await tx.supportMessage.findUnique({
        where: { requestKey: input.requestKey },
        select: { ticketId: true, userId: true, authorType: true },
      });
      if (existing) {
        if (
          existing.ticketId === ticketId &&
          existing.userId === userId &&
          existing.authorType === 'user'
        ) {
          return this.view(tx, userId, ticketId);
        }
        throw keyReused();
      }
      const next = statusAfterCustomerReply(current.status);
      if (next === null) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          'This ticket is closed; open a new ticket.',
          { reason: 'ticket_closed' },
        );
      }
      const now = new Date();
      await tx.supportMessage.create({
        data: {
          ticketId,
          userId,
          authorType: 'user',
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
      return this.view(tx, userId, ticketId);
    });
  }

  /** The ticket a create `requestKey` already made for this user, or `null`. */
  private async replayedTicket(
    userId: string,
    requestKey: string,
  ): Promise<SupportTicketView | null> {
    const row = await this.prisma.supportTicket.findUnique({
      where: { requestKey },
      select: { id: true, userId: true },
    });
    if (!row) return null;
    if (row.userId !== userId) throw keyReused();
    return this.view(this.prisma, userId, row.id);
  }

  private async view(
    db: PrismaService | DatabaseTransaction,
    userId: string,
    ticketId: string,
  ): Promise<SupportTicketView> {
    const row = await db.supportTicket.findFirst({
      where: { id: ticketId, userId },
      select: { ...TICKET_SELECT, messages: { select: MESSAGE_SELECT } },
    });
    if (!row) throw notFound();
    return customerTicketView(row);
  }
}

function notFound(): ApiException {
  return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Support ticket not found.');
}

function keyReused(): ApiException {
  return new ApiException(
    HttpStatus.CONFLICT,
    'CONFLICT',
    'This request key was already used for another request; make a new one.',
    { reason: 'request_key_reused' },
  );
}
