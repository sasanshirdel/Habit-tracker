import { QUEUE_CAP } from './queue';

/**
 * The numbers the "Offline and devices" help page (backlog P8-08, `/settings/offline`) and
 * `docs/pwa-offline.md` state, taken from the code where the web app can import it.
 */
export const OFFLINE_HELP_FACTS = {
  /** Writes that can wait on one device (ADR-0068 §2). */
  queueCap: QUEUE_CAP,
  /**
   * How late a reminder arrives: the worker's `reminders.scan-5m` runs at minutes 2, 7, … 57 UTC
   * (`REMINDERS_SCAN_SCHEDULE`, ADR-0073 §1), so a reminder set for 09:00 arrives 09:02–09:07.
   * The API's schedule test pins that cron; change both together.
   */
  reminderMinDelayMinutes: 2,
  reminderMaxDelayMinutes: 7,
} as const;
