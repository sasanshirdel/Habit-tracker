import { z } from 'zod';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';

/**
 * Jobs of the notifications module (backlog P8-04, ADR-0070). `notifications.deliver` sends one
 * queued delivery through its channel adapter (enqueued only for available non-in-app channels,
 * delayed past quiet hours — none in this phase); `notifications.purge` deletes expired and
 * long-handled notifications once a day.
 */
export const NOTIFICATION_DELIVER_JOB = defineJob({
  name: 'notifications.deliver',
  queue: 'system',
  schema: z.strictObject({ deliveryId: z.uuid() }),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 30_000 } },
});

export const NOTIFICATIONS_PURGE_JOB = defineJob({
  name: 'notifications.purge',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Daily at 01:05 UTC: minute 5 is used by no other job (analytics every 15 min, experiments :20,
 * idempotency purge :25, reviews :40, the daily purges 23:30–23:55, materialisation 00:10).
 */
export const NOTIFICATIONS_PURGE_SCHEDULE = defineSchedule({
  id: 'notifications.purge-daily',
  job: NOTIFICATIONS_PURGE_JOB,
  cron: '5 1 * * *',
  payload: {},
  description: 'Delete expired notifications and those read or dismissed 30+ days ago (ADR-0070).',
});

/** Every recurring job of the notifications module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const NOTIFICATION_SCHEDULES = [NOTIFICATIONS_PURGE_SCHEDULE] as const;
