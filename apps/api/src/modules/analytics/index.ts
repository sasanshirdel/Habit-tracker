/**
 * Public surface of the analytics feature module (ADR-0006: other code imports only this file).
 *
 * P6-01 (ADR-0055): the metric registry's read API (`/analytics/definitions`,
 * `/analytics/metrics`), `analytics_snapshots` with the nightly materialisation and the stale
 * sweep (`AnalyticsJobsModule`, `ANALYTICS_SCHEDULES`), and the empty `analytics` export section.
 * P6-03 (ADR-0057): `GET /insights`, the engine's insight detectors computed on read.
 */
export {
  ANALYTICS_JOB_POLICY,
  ANALYTICS_MATERIALISE_JOB,
  ANALYTICS_MATERIALISE_SCHEDULE,
  ANALYTICS_RECOMPUTE_JOB,
  ANALYTICS_RECOMPUTE_SCHEDULE,
  ANALYTICS_SCHEDULES,
  AnalyticsMaterialiseHandler,
  AnalyticsRecomputeHandler,
} from './analytics-jobs.js';
export { ANALYTICS_POLICY, AnalyticsService, metricIdsFor } from './analytics.service.js';
export { loadAnalyticsInput } from './analytics-data.js';
export { insightSchema } from './insights.schemas.js';
export { InsightsService } from './insights.service.js';
export { AnalyticsDataExportContributor } from './analytics-data-export.contributor.js';
export { AnalyticsJobsModule, AnalyticsModule } from './analytics.module.js';
