import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import type { SupportTicketList, SupportTicketView } from '@habit/shared-types';
import type { SupportReplyRequest, SupportTicketCreateRequest } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import {
  ApiDoc,
  ApiTag,
  apiErrorSchema,
  validationFailedErrorSchema,
} from '../../openapi/index.js';
import { RateLimit } from '../../rate-limit/index.js';
import {
  supportReplyBodySchema,
  supportTicketCreateBodySchema,
  supportTicketIdParamSchema,
  supportTicketListSchema,
  supportTicketSchema,
} from './support.schemas.js';
import { SupportService } from './support.service.js';

const NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Private: another user’s ticket ' +
  'answers 404 exactly like a missing one; message text is never logged. A ticket gives the ' +
  'support team no access to your habits, journal or AI conversations.';

const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const notFound = { description: 'Not one of yours.', schema: apiErrorSchema };
const ticketId = () => Param('ticketId', new ZodValidationPipe(supportTicketIdParamSchema));

/**
 * Customer support tickets (backlog P10-11 part 1, ADR-0098) under `/api/v1/support/tickets`. No
 * `@Public`, so the global `AuthGuard` requires a session and, for writes, the CSRF token. Core
 * (no module switch): support stays reachable while optional modules are off.
 */
@ApiTag('Support', 'Support tickets: ask the support team for help and read their replies.')
@Controller('support/tickets')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @ApiDoc({
    operationId: 'listSupportTickets',
    summary: 'Your support tickets',
    description: `Newest activity first, at most 100. Rate-limit class \`default\`. ${NOTE}`,
    responses: { 200: { description: 'Your tickets.', schema: supportTicketListSchema } },
  })
  @Get()
  list(@CurrentUser() user: RequestPrincipal): Promise<SupportTicketList> {
    return this.support.list(user.userId);
  }

  @ApiDoc({
    operationId: 'createSupportTicket',
    summary: 'Open a support ticket',
    description: `Opens a ticket (status \`open\`) with its first message. A retry with the same \`requestKey\` answers the same ticket; a key used for something else answers 409 \`CONFLICT\`. Rate-limit class \`support-ticket\` (5 per hour per user). ${NOTE}`,
    responses: {
      201: { description: 'The ticket.', schema: supportTicketSchema },
      400: invalid,
      409: { description: 'Request key reused.', schema: apiErrorSchema },
    },
  })
  @RateLimit('support-ticket')
  @HttpCode(HttpStatus.CREATED)
  @Post()
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(supportTicketCreateBodySchema)) body: SupportTicketCreateRequest,
  ): Promise<SupportTicketView> {
    return this.support.create(user.userId, body);
  }

  @ApiDoc({
    operationId: 'getSupportTicket',
    summary: 'One of your support tickets',
    description: `The ticket with every message, oldest first. ${NOTE}`,
    responses: {
      200: { description: 'The ticket.', schema: supportTicketSchema },
      400: invalid,
      404: notFound,
    },
  })
  @Get(':ticketId')
  get(@CurrentUser() user: RequestPrincipal, @ticketId() id: string): Promise<SupportTicketView> {
    return this.support.get(user.userId, id);
  }

  @ApiDoc({
    operationId: 'replyToSupportTicket',
    summary: 'Reply to a support ticket',
    description: `Adds your message; the ticket goes back to \`open\` (a \`resolved\` ticket reopens). A \`closed\` ticket answers 409 \`CONFLICT\` (open a new one). Same \`requestKey\` rule as opening a ticket. Rate-limit class \`default\`. ${NOTE}`,
    responses: {
      201: { description: 'The ticket with your reply.', schema: supportTicketSchema },
      400: invalid,
      404: notFound,
      409: { description: 'Ticket closed, or request key reused.', schema: apiErrorSchema },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post(':ticketId/messages')
  reply(
    @CurrentUser() user: RequestPrincipal,
    @ticketId() id: string,
    @Body(new ZodValidationPipe(supportReplyBodySchema)) body: SupportReplyRequest,
  ): Promise<SupportTicketView> {
    return this.support.reply(user.userId, id, body);
  }
}
