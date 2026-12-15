import { Body, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminSupportAssignBodySchema,
  adminSupportListQuerySchema,
  adminSupportReplyBodySchema,
  adminSupportStatusBodySchema,
  adminSupportTicketIdParamSchema,
  type AdminSupportAssignInput,
  type AdminSupportListQuery,
  type AdminSupportListResponse,
  type AdminSupportReplyInput,
  type AdminSupportStatusInput,
  type AdminSupportTicketView,
  type AdminSupportWriteResponse,
} from './admin-support.schemas.js';
import { AdminSupportService, type SupportActor } from './admin-support.service.js';

const ticketId = () => Param('ticketId', new ZodValidationPipe(adminSupportTicketIdParamSchema));

/**
 * Support ticket administration under `/api/v1/admin/support` (backlog P10-11 part 1,
 * ADR-0098). Not in the OpenAPI document (ADR-0005). Reads need `support.tickets.read`, writes
 * `support.tickets.reply` (Owner, Super Admin, Support Admin). Reads and writes are audited in
 * their transaction; every write carries a UUID `requestKey`.
 *
 * - `GET tickets?status=&assigned=me|unassigned&cursor=&limit=` — the queue (newest first).
 * - `GET tickets/:ticketId` — one ticket with its thread.
 * - `POST tickets/:ticketId/reply` `{ message, requestKey }` — reply (open → pending).
 * - `POST tickets/:ticketId/status` `{ status, requestKey }`.
 * - `POST tickets/:ticketId/assign` `{ to: 'me' | 'nobody', requestKey }`.
 */
@AdminController('support')
export class AdminSupportController {
  constructor(private readonly support: AdminSupportService) {}

  @RequireAdminPermission('support.tickets.read')
  @Get('tickets')
  list(
    @Query(new ZodValidationPipe(adminSupportListQuerySchema)) query: AdminSupportListQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSupportListResponse> {
    return this.support.list(actorOf(admin), query);
  }

  @RequireAdminPermission('support.tickets.read')
  @Get('tickets/:ticketId')
  ticket(
    @ticketId() id: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSupportTicketView> {
    return this.support.ticket(actorOf(admin), id);
  }

  @RequireAdminPermission('support.tickets.reply')
  @Post('tickets/:ticketId/reply')
  @HttpCode(200)
  reply(
    @ticketId() id: string,
    @Body(new ZodValidationPipe(adminSupportReplyBodySchema)) body: AdminSupportReplyInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSupportWriteResponse> {
    return this.support.reply(actorOf(admin), id, body);
  }

  @RequireAdminPermission('support.tickets.reply')
  @Post('tickets/:ticketId/status')
  @HttpCode(200)
  setStatus(
    @ticketId() id: string,
    @Body(new ZodValidationPipe(adminSupportStatusBodySchema)) body: AdminSupportStatusInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSupportWriteResponse> {
    return this.support.setStatus(actorOf(admin), id, body);
  }

  @RequireAdminPermission('support.tickets.reply')
  @Post('tickets/:ticketId/assign')
  @HttpCode(200)
  assign(
    @ticketId() id: string,
    @Body(new ZodValidationPipe(adminSupportAssignBodySchema)) body: AdminSupportAssignInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSupportWriteResponse> {
    return this.support.assign(actorOf(admin), id, body);
  }
}

function actorOf(admin: AdminPrincipal): SupportActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
