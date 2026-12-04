/**
 * Public surface of the reminders module (ADR-0006: other code imports only this file).
 *
 * P8-07 (ADR-0073): the `reminders.scan` job (every five minutes) and its producers.
 */
export {
  REMINDERS_SCAN_JOB,
  REMINDERS_SCAN_SCHEDULE,
  REMINDER_SCHEDULES,
  RemindersScanHandler,
} from './reminder-jobs.js';
export {
  REMINDER_SCAN_LIMITS,
  ReminderScanService,
  type ReminderKind,
  type ReminderScanCounts,
} from './reminder-scan.service.js';
export { RemindersJobsModule } from './reminders.module.js';
