import { Controller, Get } from '@nestjs/common';
import type { AccountPlan, PlanCatalog } from '@habit/shared-types';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiDoc, ApiTag } from '../../openapi/index.js';
import { PrismaService } from '../../database/index.js';
import { ENTITLEMENT_COUNTERS } from './entitlement-enforcement.js';
import { accountPlanSchema, planCatalogSchema } from './billing.schemas.js';
import { EntitlementService } from './entitlement.service.js';
import { PlanCatalogService } from './plan-catalog.service.js';

const NOTE =
  'Signed in only. Rate-limit class `default` (per user). Read-only: there are no purchase, ' +
  'checkout or plan-change routes (no payment provider is chosen, ADR-0074).';

/**
 * Plans (backlog P9-01, ADR-0074): the catalog and the caller's own plan. No `@Public`, so the
 * global `AuthGuard` requires a session.
 */
@ApiTag('Plans', 'Plans, their entitlements and prices, and your current plan (read-only).')
@Controller()
export class BillingController {
  constructor(
    private readonly catalog: PlanCatalogService,
    private readonly entitlements: EntitlementService,
    private readonly prisma: PrismaService,
  ) {}

  @ApiDoc({
    operationId: 'listPlans',
    summary: 'The plan catalog',
    description: `Active plans with their published version's entitlements and offered prices (placeholder and inactive prices are never listed). ${NOTE}`,
    responses: { 200: { description: 'The catalog.', schema: planCatalogSchema } },
  })
  @Get('plans')
  plans(): Promise<PlanCatalog> {
    return this.catalog.catalog();
  }

  @ApiDoc({
    operationId: 'getAccountPlan',
    summary: 'Your plan',
    description: `Your plan version (the default \`free\` plan when nothing is assigned), your subscription's lifecycle status, period end, renewal mode and grace cutoff, every entitlement it grants, and your active habit and goal counts. ${NOTE}`,
    responses: { 200: { description: 'Your plan.', schema: accountPlanSchema } },
  })
  @Get('account/plan')
  async mine(@CurrentUser() user: RequestPrincipal): Promise<AccountPlan> {
    const [resolved, activeHabits, activeGoals] = await Promise.all([
      this.entitlements.forRequest(user, user.userId),
      ENTITLEMENT_COUNTERS['habits.active.max'](this.prisma, user.userId),
      ENTITLEMENT_COUNTERS['goals.active.max'](this.prisma, user.userId),
    ]);
    const a = resolved.assignment;
    return {
      plan: resolved.plan,
      assignment: a
        ? {
            status: a.status,
            source: a.source,
            startsAt: a.startsAt.toISOString(),
            endsAt: a.endsAt?.toISOString() ?? null,
            renewal: a.renewal === 'auto' ? 'auto' : 'manual',
            graceEndsAt: a.graceEndsAt?.toISOString() ?? null,
          }
        : null,
      entitlements: [...resolved.entitlements],
      usage: { activeHabits, activeGoals },
    };
  }
}
