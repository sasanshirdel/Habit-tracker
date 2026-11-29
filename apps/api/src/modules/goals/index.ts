/**
 * Public surface of the goals feature module (ADR-0006: other code imports only this file).
 *
 * P4-01 (ADR-0039): the `goals` table, `GoalService` and routes under `/goals` (create, list with
 * filters and sorts, read, edit incl. status, archive / restore, delete / undelete), the daily
 * purge of deleted goals (`GoalsJobsModule`, `GOAL_SCHEDULES`) and the `goals` export section.
 * P4-02 (ADR-0041): milestones and the append-only progress history (`GoalProgressService`,
 * routes under `/goals/{goalId}/…`, pure calculation in `goal-progress.ts`).
 * P4-03 (ADR-0042): `GET /goals/{goalId}/links` (`GoalLinksService`) lists linked habits and tasks.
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
export {
  GoalChildNotFoundError,
  GoalProgressService,
  type GoalConflictReason,
} from './goal-progress.service.js';
export {
  amountFraction,
  countingEntries,
  currentAmount,
  milestoneAmountReached,
  progressSeries,
  summarizeProgress,
  wholePercent,
  type ProgressEntryFact,
} from './goal-progress.js';
export { GoalLinksService, goalTaskCounts } from './goal-links.service.js';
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
