import { Body, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminBillingUserLookupSchema,
  adminGatewayBodySchema,
  adminGatewayParamSchema,
  adminPaymentsQuerySchema,
  adminPlanGrantBodySchema,
  adminPlanRevokeBodySchema,
  adminSubscriptionsQuerySchema,
  adminUserIdParamSchema,
  type AdminBillingAccountView,
  type AdminBillingUserLookup,
  type AdminGatewayInput,
  type AdminGatewayView,
  type AdminPage,
  type AdminPaymentView,
  type AdminPaymentsQuery,
  type AdminPlanGrantInput,
  type AdminPlanRevokeInput,
  type AdminPlanView,
  type AdminSubscriptionView,
  type AdminSubscriptionsQuery,
  type AdminSwitchableProvider,
} from './admin-billing.schemas.js';
import { AdminBillingService, type BillingActor } from './admin-billing.service.js';

/**
 * Billing administration under `/api/v1/admin/billing` (backlog P10-08 part 1, ADR-0092). Not in
 * the OpenAPI document (ADR-0005). Reads need the matching `*.read` permission; writes need a
 * write permission whose catalogue entry demands a fresh step-up, and are audited with before /
 * after (and the admin's reason) in the same transaction.
 *
 * - `GET plans` (`plans.read`) — plans, versions, entitlements and prices (read-only; a price
 *   change is a new plan version — there is no price write route).
 * - `GET subscriptions` (`subscriptions.read`), `GET payments` (`payments.read`) — newest first,
 *   filters, `?cursor=` / `?limit=`; audited `admin.billing.records_viewed` since part 2
 *   (ADR-0095).
 * - `GET gateways` (`payments.read`), `PUT gateways/:provider` `{ enabled }`
 *   (`payments.providers.write`: Owner / Super Admin, step-up) — on/off only; never a credential.
 * - `GET users/lookup?userId=|email=` (`subscriptions.read`) — one account's billing by exact id or
 *   e-mail (audited `admin.users.viewed` with `via: billing` since P10-07, ADR-0094); `POST users/:userId/plan/grant` `{ planKey, days, reason, requestKey }` and
 *   `POST users/:userId/plan/revoke` `{ reason, requestKey }` (`subscriptions.adjust`, step-up).
 */
@AdminController('billing')
export class AdminBillingController {
  constructor(private readonly billing: AdminBillingService) {}

  @RequireAdminPermission('plans.read')
  @Get('plans')
  async plans(): Promise<{ items: AdminPlanView[] }> {
    return { items: await this.billing.plans() };
  }

  @RequireAdminPermission('subscriptions.read')
  @Get('subscriptions')
  subscriptions(
    @Query(new ZodValidationPipe(adminSubscriptionsQuerySchema)) query: AdminSubscriptionsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminPage<AdminSubscriptionView>> {
    return this.billing.subscriptions(actorOf(admin), query);
  }

  @RequireAdminPermission('payments.read')
  @Get('payments')
  payments(
    @Query(new ZodValidationPipe(adminPaymentsQuerySchema)) query: AdminPaymentsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminPage<AdminPaymentView>> {
    return this.billing.payments(actorOf(admin), query);
  }

  @RequireAdminPermission('payments.read')
  @Get('gateways')
  async gateways(): Promise<{ items: AdminGatewayView[] }> {
    return { items: await this.billing.gateways() };
  }

  @RequireAdminPermission('payments.providers.write')
  @Put('gateways/:provider')
  setGateway(
    @Param('provider', new ZodValidationPipe(adminGatewayParamSchema))
    provider: AdminSwitchableProvider,
    @Body(new ZodValidationPipe(adminGatewayBodySchema)) body: AdminGatewayInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminGatewayView> {
    return this.billing.setGateway(actorOf(admin), provider, body.enabled);
  }

  @RequireAdminPermission('subscriptions.read')
  @Get('users/lookup')
  lookup(
    @Query(new ZodValidationPipe(adminBillingUserLookupSchema)) query: AdminBillingUserLookup,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminBillingAccountView> {
    return this.billing.lookup(actorOf(admin), query);
  }

  @RequireAdminPermission('subscriptions.adjust')
  @HttpCode(HttpStatus.OK)
  @Post('users/:userId/plan/grant')
  grant(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(adminPlanGrantBodySchema)) body: AdminPlanGrantInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminBillingAccountView> {
    return this.billing.grant(actorOf(admin), userId, body);
  }

  @RequireAdminPermission('subscriptions.adjust')
  @HttpCode(HttpStatus.OK)
  @Post('users/:userId/plan/revoke')
  revoke(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(adminPlanRevokeBodySchema)) body: AdminPlanRevokeInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminBillingAccountView> {
    return this.billing.revoke(actorOf(admin), userId, body);
  }
}

export function actorOf(admin: AdminPrincipal): BillingActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
