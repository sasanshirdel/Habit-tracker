import { Module } from '@nestjs/common';
import { NotificationsCoreModule } from '../notifications/index.js';
import { RemindersScanHandler } from './reminder-jobs.js';
import { ReminderScanService } from './reminder-scan.service.js';

/**
 * Reminders (backlog P8-07, ADR-0073): the worker-side producers of habit, task, goal, focus and
 * inactivity reminders. No routes and no tables of its own — reminder settings live on the habit
 * (`reminder_minutes`), the task (`reminders`) and `notification_settings`; delivery is the
 * notifications module's.
 */
@Module({
  imports: [NotificationsCoreModule],
  providers: [ReminderScanService, RemindersScanHandler],
  exports: [RemindersScanHandler, ReminderScanService],
})
export class RemindersJobsModule {}
