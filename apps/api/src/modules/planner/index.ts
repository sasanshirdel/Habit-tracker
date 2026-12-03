/**
 * Public surface of the planner feature module (ADR-0006: other code imports only this file).
 *
 * P4-07 (ADR-0045): time blocks, available hours and conflicts; `PlannerService` and routes under
 * `/planner`, and the `planner` export section.
 */
export {
  PlannerNotFoundError,
  PlannerService,
  PlannerWriteError,
  localMinuteAt,
  SUGGESTION_HISTORY_SAMPLE,
  toAvailability,
  toPlannerBlock,
  type PlannerWriteErrorCode,
} from './planner.service.js';
export { PlannerDataExportContributor } from './planner-data-export.contributor.js';
export { PlannerModule } from './planner.module.js';
