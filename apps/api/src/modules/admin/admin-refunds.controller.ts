import { Body, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import { actorOf } from './admin-billing.controller.js';
import {
  adminPaymentIdParamSchema,
  adminRecentRefundsQuerySchema,
  adminRefundCreateBodySchema,
  type AdminRecentRefundsQuery,
  type AdminRefundCreateInput,
  type AdminRefundResult,
  type AdminRefundView,
} from './admin-refunds.schemas.js';
import { AdminRefundsService } from './admin-refunds.service.js';

/**
 * The admin refund action under `/api/v1/admin/billing` (backlog P9-10 part 2 / P10-08 #94
 * part 3, ADR-0102). Not in the OpenAPI document (ADR-0005).
 *
 * - `POST payments/:paymentId/refunds` (`payments.refund`: catalogue step-up; interim Owner only,
 *   ROADMAP decision #92) — body `{ amountMinor?, reasonCode?, reason, requestKey }`. Answers the
 *   refund as recorded (`pending` once Stripe accepted it; final state by webhook only) and
 *   `changed: false` for a replayed request key. Refusals: 409 `ADMIN_REFUND_REFUSED`
 *   (`details.reason`), 404 for an unknown payment, 503 `PAYMENT_UNAVAILABLE` when the provider
 *   could not be reached (the amount stays held; retry with the same key).
 * - `GET payments/:paymentId/refunds`, `GET refunds?limit=` (`payments.read`) — audited reads.
 */
@AdminController('billing')
export class AdminRefundsController {
  constructor(private readonly refunds: AdminRefundsService) {}

  @RequireAdminPermission('payments.refund')
  @HttpCode(HttpStatus.OK)
  @Post('payments/:paymentId/refunds')
  request(
    @Param('paymentId', new ZodValidationPipe(adminPaymentIdParamSchema)) paymentId: string,
    @Body(new ZodValidationPipe(adminRefundCreateBodySchema)) body: AdminRefundCreateInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminRefundResult> {
    return this.refunds.request(actorOf(admin), paymentId, body);
  }

  @RequireAdminPermission('payments.read')
  @Get('payments/:paymentId/refunds')
  forPayment(
    @Param('paymentId', new ZodValidationPipe(adminPaymentIdParamSchema)) paymentId: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<{ items: AdminRefundView[] }> {
    return this.refunds.forPayment(actorOf(admin), paymentId);
  }

  @RequireAdminPermission('payments.read')
  @Get('refunds')
  recent(
    @Query(new ZodValidationPipe(adminRecentRefundsQuerySchema)) query: AdminRecentRefundsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<{ items: AdminRefundView[] }> {
    return this.refunds.recent(actorOf(admin), query);
  }
}
