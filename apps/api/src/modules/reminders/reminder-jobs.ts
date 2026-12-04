import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { ReminderScanService } from './reminder-scan.service.js';

/**
 * Every five minutes (P8-07, ADR-0073): send the habit, task, goal, focus and inactivity
 * reminders whose instant lies in the last 30 minutes, through `NotificationService.notify` with
 * deterministic dedupe keys. Idempotent, no payload; counts only in the logs.
 */
export const REMINDERS_SCAN_JOB = defineJob({
  name: 'reminders.scan',
  queue: 'system',
  schema: z.strictObject({}),
  // A retry runs the same window again; the dedupe keys keep it to one send.
  options: { attempts: 2, backoff: { type: 'exponential' as const, delay: 30_000 } },
});

/**
 * Minutes 2, 7, 12, … 57 of every hour (ADR-0026 addendum): every five minutes, on minutes no
 * other job uses (analytics every 15 min at :00/:15/:30/:45, notification purge 01:05,
 * experiments :20, idempotency purge :25, the daily purges 23:30–23:55, reviews :40,
 * materialisation 00:10). A reminder set for 09:00 arrives by 09:02–09:07.
 */
export const REMINDERS_SCAN_SCHEDULE = defineSchedule({
  id: 'reminders.scan-5m',
  job: REMINDERS_SCAN_JOB,
  cron: '2-57/5 * * * *',
  payload: {},
  description:
    'Send habit, task, goal, focus and inactivity reminders due in the last 30 minutes (ADR-0073).',
});

/** Every recurring job of the reminders module, for the worker's `JOB_SCHEDULES`. */
export const REMINDER_SCHEDULES = [REMINDERS_SCAN_SCHEDULE] as const;

/** Worker handler for `reminders.scan`. */
@Injectable()
export class RemindersScanHandler {
  readonly definition = REMINDERS_SCAN_JOB;

  constructor(private readonly scanner: ReminderScanService) {}

  async handle(): Promise<void> {
    await this.scanner.scan(new Date());
  }
}
