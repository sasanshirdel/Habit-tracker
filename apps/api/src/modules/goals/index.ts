/**
 * Public surface of the goals feature module (ADR-0006: other code imports only this file).
 *
 * P4-01 (ADR-0039): the `goals` table, `GoalService` and routes under `/goals` (create, list with
 * filters and sorts, read, edit incl. status, archive / restore, delete / undelete), the daily
 * purge of deleted goals (`GoalsJobsModule`, `GOAL_SCHEDULES`) and the `goals` export section.
 */
export {
  GoalCategoryNotFoundError,
  GoalNotFoundError,
  GoalService,
  GoalWriteError,
  GOAL_DELETED_RESTORE_MS,
  type GoalWriteErrorCode,
} from './goal.service.js';
export { applyStatus } from './goal-rules.js';
export { toGoal } from './goal-mappers.js';
export { GoalsDataExportContributor } from './goals-data-export.contributor.js';
export { GoalsJobsModule, GoalsModule } from './goals.module.js';
export {
  GOAL_PURGE_JOB,
  GOAL_PURGE_SCHEDULE,
  GOAL_SCHEDULES,
  GoalPurgeHandler,
  GoalPurgeService,
} from './goal-purge.js';
