/**
 * `@habit/habit-engine` — pure, deterministic habit logic shared by the API (and, later, the web
 * app's offline mode). Backlog P3-02, ADR-0029: the schedule engine; P3-04, ADR-0031: occurrence
 * statuses and check-in rules; P3-05, ADR-0034: streaks and consistency metrics; P4-05, ADR-0044: task recurrence and reminder instants; P4-07, ADR-0045: planner conflicts. No I/O, no clock, no dependencies but the workspace's type/constant
 * packages.
 */
export {
  addDays,
  dayToGregorian,
  daysBetween,
  ENGINE_DATE_MAX,
  ENGINE_DATE_MIN,
  formatLocalDate,
  gregorianMonthLength,
  gregorianToDay,
  isGregorianLeapYear,
  isLocalDate,
  isoWeekday,
  isoWeekdayOf,
  parseLocalDate,
  type DayNumber,
  type GregorianDate,
} from './dates.js';
export { ScheduleInputError, type ScheduleInputErrorCode } from './errors.js';
export {
  computeMetrics,
  METRICS_LIMITS,
  metricsRecordRanges,
  type CompletionSummary,
  type ConsistencyBucket,
  type MetricsInput,
  type MetricsResult,
  type MetricsUnit,
  type StreakRun,
  type StreakSummary,
} from './metrics.js';
export { periodContaining, type PeriodKind, type PeriodOptions } from './periods.js';
export {
  assertRecurrenceRule,
  isRecurrence,
  listRecurrences,
  nextRecurrence,
  parseRRule,
  RECURRENCE_ENGINE_LIMITS,
  toRRule,
  type RecurrenceOccurrence,
} from './recurrence.js';
export { isLocalTime, reminderInstant, zonedInstant } from './reminders.js';
export {
  computeSchedule,
  ENGINE_LIMITS,
  LAST_DAY,
  versionIdOn,
  type InactiveReason,
  type ScheduleDay,
  type ScheduleDayState,
  type ScheduleInput,
  type SchedulePauseInput,
  type SchedulePeriod,
  type ScheduleResult,
  type ScheduleRuleState,
  type ScheduleVersionInput,
} from './schedule.js';
export {
  dayToSolarHijri,
  isSolarHijriLeapYear,
  SOLAR_HIJRI_YEAR_MAX,
  SOLAR_HIJRI_YEAR_MIN,
  solarHijriMonthLength,
  solarHijriToDay,
  type SolarHijriDate,
} from './solar-hijri.js';
export {
  checkInRefusal,
  computeStatuses,
  judgeValue,
  statusRecordRange,
  type CheckInAction,
  type CheckInRefusal,
  type DayProgress,
  type DayStatus,
  type DayTiming,
  type PeriodStatus,
  type PeriodStatusValue,
  type StatusInput,
  type StatusRecordInput,
  type StatusResult,
  type StatusVersionInput,
} from './status.js';
export { isTimeZone, localDateAt } from './time-zone.js';
export {
  analyzePlanner,
  assertPlannerBlock,
  firstFreeStart,
  MINUTES_PER_DAY,
  plannedMinutesOf,
  PLANNER_CONFLICT_KINDS,
  PlannerInputError,
  reservedRange,
  shiftWithinDay,
  snapMinutes,
  type PlannerAnalysis,
  type PlannerAvailability,
  type PlannerBlockInput,
  type PlannerConflict,
  type PlannerConflictKind,
  type PlannerDaySummary,
  type PlannerTimes,
  type PlannerWindow,
} from './planner.js';
export {
  REVIEW_BLOCK_KINDS,
  REVIEW_KINDS,
  ReviewInputError,
  reviewMetrics,
  reviewPeriod,
  type ReviewBlockInput,
  type ReviewBlockKind,
  type ReviewDayMetrics,
  type ReviewKind,
  type ReviewMetrics,
  type ReviewPeriod,
  type ReviewTaskInput,
  type ReviewTaskStatus,
} from './reviews.js';
