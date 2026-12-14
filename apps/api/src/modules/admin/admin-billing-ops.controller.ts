import { Body, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminCouponCreateBodySchema,
  adminCouponDeactivateBodySchema,
  adminCouponIdParamSchema,
  adminPlanDraftBodySchema,
  adminPlanKeyParamSchema,
  adminPlanVersionActionBodySchema,
  adminPlanVersionIdParamSchema,
  adminProblemPaymentsQuerySchema,
  adminWebhookEventsQuerySchema,
  type AdminChangeResult,
  type AdminCouponCreateInput,
  type AdminCouponDeactivateInput,
  type AdminCouponView,
  type AdminPlanDraftInput,
  type AdminPlanVersionActionInput,
  type AdminProblemPaymentView,
  type AdminProblemPaymentsQuery,
  type AdminReconciliationView,
  type AdminWebhookEventView,
  type AdminWebhookEventsQuery,
} from './admin-billing-ops.schemas.js';
import { AdminBillingOpsService } from './admin-billing-ops.service.js';
import { actorOf } from './admin-billing.controller.js';
import type { AdminPage, AdminPlanView } from './admin-billing.schemas.js';

/**
 * Billing administration part 2 under `/api/v1/admin/billing` (backlog P10-08, ADR-0095). Not in
 * the OpenAPI document (ADR-0005). Every route declares one catalogue permission; writes need a
 * permission whose catalogue entry demands a fresh step-up, a reason and a request key, and are
 * audited with before / after in the same transaction.
 *
 * - `GET operations/reconciliation`, `GET operations/webhooks?status=&provider=`,
 *   `GET operations/payments?state=failed|unreconciled|pending` (`payments.read`) — read-only,
 *   identifiers only, users by id; every read audited `admin.billing.records_viewed`.
 * - `GET coupons` (`coupons.read`); `POST coupons` and `POST coupons/:couponId/deactivate`
 *   (`coupons.write`, step-up). No edit route: coupon terms are immutable (trigger).
 * - `POST plans/:planKey/drafts`, `POST plans/versions/:versionId/discard`,
 *   `POST plans/versions/:versionId/publish` (`plans.write`, step-up). Published versions and
 *   their prices are never edited (trigger): a price change is a new version.
 */
@AdminController('billing')
export class AdminBillingOpsController {
  constructor(private readonly ops: AdminBillingOpsService) {}

  @RequireAdminPermission('payments.read')
  @Get('operations/reconciliation')
  reconciliation(@CurrentAdmin() admin: AdminPrincipal): Promise<AdminReconciliationView> {
    return this.ops.reconciliation(actorOf(admin));
  }

  @RequireAdminPermission('payments.read')
  @Get('operations/webhooks')
  webhooks(
    @Query(new ZodValidationPipe(adminWebhookEventsQuerySchema)) query: AdminWebhookEventsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminPage<AdminWebhookEventView>> {
    return this.ops.webhookEvents(actorOf(admin), query);
  }

  @RequireAdminPermission('payments.read')
  @Get('operations/payments')
  payments(
    @Query(new ZodValidationPipe(adminProblemPaymentsQuerySchema))
    query: AdminProblemPaymentsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminPage<AdminProblemPaymentView>> {
    return this.ops.problemPayments(actorOf(admin), query);
  }

  @RequireAdminPermission('coupons.read')
  @Get('coupons')
  async coupons(): Promise<{ items: AdminCouponView[] }> {
    return { items: await this.ops.coupons() };
  }

  @RequireAdminPermission('coupons.write')
  @HttpCode(HttpStatus.OK)
  @Post('coupons')
  createCoupon(
    @Body(new ZodValidationPipe(adminCouponCreateBodySchema)) body: AdminCouponCreateInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminChangeResult<AdminCouponView>> {
    return this.ops.createCoupon(actorOf(admin), body);
  }

  @RequireAdminPermission('coupons.write')
  @HttpCode(HttpStatus.OK)
  @Post('coupons/:couponId/deactivate')
  deactivateCoupon(
    @Param('couponId', new ZodValidationPipe(adminCouponIdParamSchema)) couponId: string,
    @Body(new ZodValidationPipe(adminCouponDeactivateBodySchema)) body: AdminCouponDeactivateInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminChangeResult<AdminCouponView>> {
    return this.ops.deactivateCoupon(actorOf(admin), couponId, body);
  }

  @RequireAdminPermission('plans.write')
  @HttpCode(HttpStatus.OK)
  @Post('plans/:planKey/drafts')
  createDraft(
    @Param('planKey', new ZodValidationPipe(adminPlanKeyParamSchema)) planKey: string,
    @Body(new ZodValidationPipe(adminPlanDraftBodySchema)) body: AdminPlanDraftInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    return this.ops.createDraft(actorOf(admin), planKey, body);
  }

  @RequireAdminPermission('plans.write')
  @HttpCode(HttpStatus.OK)
  @Post('plans/versions/:versionId/discard')
  discardDraft(
    @Param('versionId', new ZodValidationPipe(adminPlanVersionIdParamSchema)) versionId: string,
    @Body(new ZodValidationPipe(adminPlanVersionActionBodySchema))
    body: AdminPlanVersionActionInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    return this.ops.discardDraft(actorOf(admin), versionId, body);
  }

  @RequireAdminPermission('plans.write')
  @HttpCode(HttpStatus.OK)
  @Post('plans/versions/:versionId/publish')
  publish(
    @Param('versionId', new ZodValidationPipe(adminPlanVersionIdParamSchema)) versionId: string,
    @Body(new ZodValidationPipe(adminPlanVersionActionBodySchema))
    body: AdminPlanVersionActionInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    return this.ops.publish(actorOf(admin), versionId, body);
  }
}
