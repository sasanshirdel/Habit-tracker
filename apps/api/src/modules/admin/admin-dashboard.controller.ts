import { Get, Query } from '@nestjs/common';
import { RequireAdminPermission } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { defaultPeriod } from './admin-dashboard-metrics.js';
import {
  AdminDashboardService,
  type HealthMetrics,
  type OverviewMetrics,
  type PeriodMetrics,
} from './admin-dashboard.service.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminDashboardPeriodQuerySchema,
  type AdminDashboardPeriodQuery,
} from './admin.schemas.js';

/**
 * Owner dashboard metrics under `/api/v1/admin/dashboard` (backlog P10-06 part 2, ADR-0090,
 * `docs/admin-dashboard-metrics.md`). Aggregate-only — counts, sums and rates, never a per-user
 * value — so every route needs `dashboard.read` and no step-up (read-only, ADR-0086). Not in the
 * OpenAPI document (ADR-0005). Recomputed on each read; nothing is cached or stored.
 *
 * - `GET overview` — as of now: users (total, pending deletion, DAU / WAU / MAU), subscriptions by
 *   state, paying subscribers, MRR / ARR per currency, and the metrics with no source data.
 * - `GET period?from&to` — inclusive UTC days (default: the 30 days ending today; ≤ 366 days; not
 *   after today): registrations per day, churn, free → paid conversion, payment success rate,
 *   paid / refunded amounts per currency, AI usage and cost.
 * - `GET health` — database and Redis up / down, payment webhook backlog and dead letters, stuck
 *   pending payments.
 */
@AdminController('dashboard')
export class AdminDashboardController {
  constructor(private readonly dashboard: AdminDashboardService) {}

  @RequireAdminPermission('dashboard.read')
  @Get('overview')
  async overview(): Promise<OverviewMetrics> {
    return this.dashboard.overview(new Date());
  }

  @RequireAdminPermission('dashboard.read')
  @Get('period')
  async period(
    @Query(new ZodValidationPipe(adminDashboardPeriodQuerySchema)) query: AdminDashboardPeriodQuery,
  ): Promise<PeriodMetrics> {
    const now = new Date();
    const fallback = defaultPeriod(now);
    return this.dashboard.period(query.from ?? fallback.from, query.to ?? fallback.to, now);
  }

  @RequireAdminPermission('dashboard.read')
  @Get('health')
  async health(): Promise<HealthMetrics> {
    return this.dashboard.health(new Date());
  }
}
