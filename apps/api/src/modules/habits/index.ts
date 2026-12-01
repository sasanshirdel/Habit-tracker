/**
 * Public surface of the habits feature module (ADR-0006: other code imports only this file).
 *
 * P3-01 (ADR-0028) delivers the habit tables — categories, habits, schedule versions, recorded
 * occurrences, notes and pauses — owned by this module, the owner-scoped `HabitRepository`, the
 * row ↔ contract mappers and the module's data-export section. Account purge is covered by
 * `ON DELETE CASCADE` from `users` on every table.
 *
 * P3-03 (ADR-0030) adds schedule versioning: `HabitScheduleService.changeSchedule` (internal —
 * P3-06 exposes it over HTTP), the pure planning rules and the append-only schedule audit trail.
 *
 * P3-04 (ADR-0031) adds check-ins and statuses: `HabitCheckInService` (idempotent by client
 * operation id, append-only `habit_check_ins` log) and its routes
 * `POST /habits/{habitId}/check-ins`, `GET /habits/{habitId}/statuses`.
 *
 * P3-06 (ADR-0032) adds the habits and categories API (`HabitService`, `HabitCategoryService`,
 * routes under `/habits` and `/habit-categories`) and the daily purge of deleted habits
 * (`HabitsJobsModule`, `HABIT_SCHEDULES`).
 *
 * P3-05 (ADR-0034) adds streaks and consistency metrics (`HabitMetricsService`, route
 * `GET /habits/{habitId}/metrics`), computed by the engine's `computeMetrics`.
 *
 * P3-07 (ADR-0035) adds the weekly matrix read (`HabitWeekService`, route `GET /habits/week`):
 * every active habit's week, streaks and recent rate in one bounded read.
 *
 * P4-03 (ADR-0042): `habits.goal_id` links a habit to one of the owner's goals; `goal-link.ts`
 * holds the link check and the goal summary shared with the tasks module.
 */
export {
  GOAL_REF_SELECT,
  GoalLinkError,
  assertLinkableGoal,
  toGoalRef,
  type GoalRefRow,
} from './goal-link.js';
export {
  HabitCategoryNotFoundError,
  HabitDatesInvalidError,
  HabitRepository,
  type HabitWithSchedule,
  type NewHabit,
} from './habit.repository.js';
export {
  HabitCheckInError,
  HabitCheckInService,
  type HabitCheckInErrorCode,
} from './habit-check-in.service.js';
export {
  fromDbDate,
  scheduleColumns,
  scheduleRuleFromColumns,
  toDbDate,
  toHabit,
  toHabitCheckIn,
  toScheduleChange,
  toScheduleVersion,
  versionRuleColumns,
  type ScheduleColumns,
} from './habit-mappers.js';
export {
  HabitNotFoundError,
  HabitScheduleService,
  readScheduleContext,
  type HabitScheduleChangeResult,
  type ScheduleContext,
} from './habit-schedule.service.js';
export {
  HabitScheduleChangeError,
  planScheduleChange,
  type HabitScheduleChangeErrorCode,
  type SchedulePlan,
} from './schedule-versioning.js';
export { HabitMetricsService } from './habit-metrics.service.js';
export { engineHabitOf, loadHabitFacts, type HabitFacts } from './habit-facts.js';
export {
  HabitDetailService,
  HabitNoteError,
  HabitNoteNotFoundError,
} from './habit-detail.service.js';
export { HabitWeekService, summarizeWeek } from './habit-week.service.js';
export { goalRefSchema } from './habits.schemas.js';
export { HabitsDataExportContributor } from './habits-data-export.contributor.js';
export { HabitsJobsModule, HabitsModule } from './habits.module.js';
export {
  HabitService,
  HabitWriteError,
  HABIT_DELETED_RESTORE_MS,
  currentVersionIdOn,
  type HabitWriteErrorCode,
} from './habit.service.js';
export { HabitCategoryService } from './habit-category.service.js';
export {
  HABIT_PURGE_JOB,
  HABIT_PURGE_SCHEDULE,
  HABIT_SCHEDULES,
  HabitPurgeHandler,
  HabitPurgeService,
} from './habit-purge.js';
