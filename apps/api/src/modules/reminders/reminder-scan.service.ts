import { Injectable, Logger } from '@nestjs/common';
import {
  REMINDER_SCAN_POLICY,
  computeSchedule,
  dailyReminderSlots,
  focusPlannedEnd,
  goalReminderSlots,
  inReminderWindow,
  isTimeZone,
  minutesToLocalTime,
  reminderDedupeKey,
  reminderInstant,
} from '@habit/habit-engine';
import type { TaskReminder } from '@habit/shared-types';
import { taskRemindersSchema, type NotificationInput } from '@habit/shared-validation';
import { PrismaService } from '../../database/index.js';
import { engineHabitOf, loadHabitFacts, toDbDate } from '../habits/index.js';
import { NotificationService, type NotifyStatus } from '../notifications/index.js';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Batch size and lifetimes of the reminder scan (P8-07, ADR-0073). */
export const REMINDER_SCAN_LIMITS = {
  /** Rows per keyset batch of each query. */
  batchSize: 500,
  /**
   * Slack of the SQL pre-filter on habit reminder minutes: the grace window, the five-minute
   * cadence and a DST gap of up to an hour; the exact check runs in {@link dailyReminderSlots}.
   */
  habitPrefilterMinutes: 100,
  /** How long a reminder stays in the centre (days): short — it is about now. */
  ttlDays: { habits: 2, tasks: 7, goals: 7, focus: 2, inactivity: 14 },
} as const;

export type ReminderKind = 'habits' | 'tasks' | 'goals' | 'focus' | 'inactivity';

export type ReminderScanCounts = Record<
  ReminderKind,
  Record<NotifyStatus | 'failed' | 'skipped', number>
>;

const emptyCounts = (): ReminderScanCounts => {
  const zero = () => ({ created: 0, duplicate: 0, disabled: 0, no_user: 0, failed: 0, skipped: 0 });
  return { habits: zero(), tasks: zero(), goals: zero(), focus: zero(), inactivity: zero() };
};

/** The profile time zone, or UTC when it is missing or unknown to `Intl`. */
const zoneOf = (tz: string | null) => (tz && isTimeZone(tz) ? tz : 'UTC');

/**
 * The reminder producers (backlog P8-07, ADR-0073), run by the `reminders.scan` job every five
 * minutes. Each producer reads only the rows that can fire now (partial / date indexes, keyset
 * batches), works out in the owner's profile time zone whether a reminder's instant lies in the
 * window `(now − 30 min, now]` (`@habit/habit-engine`, DST-safe), applies its skip rules and hands
 * the notification to `NotificationService.notify` with a deterministic dedupe key — so two
 * overlapping runs, a retry or a restart never send twice, and after downtime longer than the
 * grace window a missed reminder is skipped, not sent late. Preferences (category × channel) and
 * quiet hours are `notify`'s job. Logs carry counts only.
 */
@Injectable()
export class ReminderScanService {
  private readonly logger = new Logger('Reminders');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
  ) {}

  async scan(now: Date = new Date()): Promise<ReminderScanCounts> {
    const counts = emptyCounts();
    await this.habits(now, counts);
    await this.tasks(now, counts);
    await this.goals(now, counts);
    await this.focus(now, counts);
    await this.inactivity(now, counts);
    const sent = Object.values(counts).reduce((n, c) => n + c.created, 0);
    const failed = Object.values(counts).reduce((n, c) => n + c.failed, 0);
    if (sent + failed > 0) {
      this.logger.log({
        msg: 'reminders sent',
        sent,
        failed,
        habits: counts.habits.created,
        tasks: counts.tasks.created,
        goals: counts.goals.created,
        focus: counts.focus.created,
        inactivity: counts.inactivity.created,
      });
    }
    return counts;
  }

  private async send(
    kind: ReminderKind,
    counts: ReminderScanCounts,
    userId: string,
    input: NotificationInput,
    now: Date,
  ): Promise<void> {
    try {
      const result = await this.notifications.notify(userId, input, {
        now,
        expiresAt: new Date(now.getTime() + REMINDER_SCAN_LIMITS.ttlDays[kind] * DAY_MS),
      });
      counts[kind][result.status] += 1;
    } catch {
      counts[kind].failed += 1;
      this.logger.warn({ msg: 'reminder not stored', kind });
    }
  }

  // ── Habits: user-set times on due days not yet checked in ─────────────────────────────────────

  private async habits(now: Date, counts: ReminderScanCounts): Promise<void> {
    const slack = REMINDER_SCAN_LIMITS.habitPrefilterMinutes;
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      // Pre-filter in SQL: a reminder minute within `slack` minutes before the local wall clock.
      const rows = await this.prisma.$queryRaw<
        { id: string; userId: string; name: string; minutes: number[]; tz: string | null }[]
      >`
        SELECT h.id, h.user_id AS "userId", h.name, h.reminder_minutes AS minutes,
               p.timezone AS tz
        FROM habits h
        JOIN users u ON u.id = h.user_id
        LEFT JOIN user_preferences p ON p.user_id = h.user_id
        WHERE cardinality(h.reminder_minutes) > 0
          AND h.archived_at IS NULL AND h.deleted_at IS NULL AND u.deleted_at IS NULL
          AND h.id > ${cursor}::uuid
          AND EXISTS (
            SELECT 1 FROM unnest(h.reminder_minutes) AS m
            WHERE ((
              (EXTRACT(HOUR FROM (${now}::timestamptz AT TIME ZONE COALESCE(p.timezone, 'UTC'))) * 60
               + EXTRACT(MINUTE FROM (${now}::timestamptz AT TIME ZONE COALESCE(p.timezone, 'UTC'))))::int
              - m + 1440) % 1440) < ${slack}::int
          )
        ORDER BY h.id
        LIMIT ${REMINDER_SCAN_LIMITS.batchSize}`;
      for (const row of rows) {
        const tz = zoneOf(row.tz);
        const slots = dailyReminderSlots(row.minutes.map(minutesToLocalTime), tz, now.getTime());
        for (const slot of slots) {
          if (!(await this.habitWantsReminder(row.id, slot.date, tz))) {
            counts.habits.skipped += 1;
            continue;
          }
          await this.send(
            'habits',
            counts,
            row.userId,
            {
              category: 'habits',
              type: 'habit.reminder',
              titleKey: 'habitReminder.title',
              bodyKey: 'habitReminder.body',
              params: { habit: row.name },
              link: `/habits/${row.id}`,
              dedupeKey: reminderDedupeKey.habit(row.id, slot.date, slot.time),
            },
            now,
          );
        }
      }
      if (rows.length < REMINDER_SCAN_LIMITS.batchSize) break;
      cursor = rows.at(-1)!.id;
    }
  }

  /** Due (or flexible) on `date` by the engine, and nothing recorded for it yet. */
  private async habitWantsReminder(habitId: string, date: string, tz: string): Promise<boolean> {
    const recorded = await this.prisma.habitOccurrence.findUnique({
      where: { habitId_localDate: { habitId, localDate: toDbDate(date) } },
      select: { id: true },
    });
    if (recorded) return false;
    const row = await this.prisma.habit.findUnique({ where: { id: habitId } });
    if (!row || row.archivedAt !== null || row.deletedAt !== null) return false;
    const facts = await loadHabitFacts(this.prisma, row, tz);
    const [day] = computeSchedule({
      ...engineHabitOf(facts),
      range: { from: date, to: date },
    }).days;
    return day?.state === 'due' || day?.state === 'flexible';
  }

  // ── Tasks: the stored reminder definitions of open tasks ──────────────────────────────────────

  private async tasks(now: Date, counts: ReminderScanCounts): Promise<void> {
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      // A `before_due` reminder fires at most 30 days before the due date; an `on_date` one on
      // its date. Dates are compared with a day of slack either side (time zones).
      const rows = await this.prisma.$queryRaw<
        {
          id: string;
          userId: string;
          title: string;
          reminders: unknown;
          due: string | null;
          tz: string | null;
        }[]
      >`
        SELECT t.id, t.user_id AS "userId", t.title, t.reminders, t.due_date::text AS due,
               p.timezone AS tz
        FROM tasks t
        JOIN users u ON u.id = t.user_id
        LEFT JOIN user_preferences p ON p.user_id = t.user_id
        WHERE t.reminders <> '[]'::jsonb AND t.archived_at IS NULL AND t.deleted_at IS NULL
          AND t.status IN ('todo', 'in_progress') AND u.deleted_at IS NULL
          AND t.id > ${cursor}::uuid
          AND (
            t.due_date BETWEEN (${now}::timestamptz)::date - 2 AND (${now}::timestamptz)::date + 32
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(t.reminders) AS r
              WHERE r->>'kind' = 'on_date'
                AND r->>'date' BETWEEN to_char((${now}::timestamptz)::date - 2, 'YYYY-MM-DD')
                                   AND to_char((${now}::timestamptz)::date + 2, 'YYYY-MM-DD')
            )
          )
        ORDER BY t.id
        LIMIT ${REMINDER_SCAN_LIMITS.batchSize}`;
      for (const row of rows) {
        const parsed = taskRemindersSchema.safeParse(row.reminders);
        if (!parsed.success) {
          counts.tasks.skipped += 1;
          continue;
        }
        const tz = zoneOf(row.tz);
        for (const reminder of parsed.data as TaskReminder[]) {
          const at = reminderInstant(reminder, row.due, tz);
          if (at === null || !inReminderWindow(at, now.getTime())) continue;
          const fireDate =
            reminder.kind === 'on_date' ? reminder.date : shiftDate(row.due!, -reminder.daysBefore);
          await this.send(
            'tasks',
            counts,
            row.userId,
            {
              category: 'tasks',
              type: 'task.reminder',
              titleKey: 'taskReminder.title',
              bodyKey: 'taskReminder.body',
              params: { task: row.title },
              link: '/tasks',
              dedupeKey: reminderDedupeKey.task(row.id, fireDate, reminder.time),
            },
            now,
          );
        }
      }
      if (rows.length < REMINDER_SCAN_LIMITS.batchSize) break;
      cursor = rows.at(-1)!.id;
    }
  }

  // ── Goals: a week and a day before the target date, while not completed or abandoned ──────────

  private async goals(now: Date, counts: ReminderScanCounts): Promise<void> {
    const maxBefore = Math.max(...REMINDER_SCAN_POLICY.goalDaysBefore);
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await this.prisma.$queryRaw<
        {
          id: string;
          userId: string;
          title: string;
          target: string;
          minute: number | null;
          tz: string | null;
        }[]
      >`
        SELECT g.id, g.user_id AS "userId", g.title, g.target_date::text AS target,
               s.reminder_minute AS minute, p.timezone AS tz
        FROM goals g
        JOIN users u ON u.id = g.user_id
        LEFT JOIN user_preferences p ON p.user_id = g.user_id
        LEFT JOIN notification_settings s ON s.user_id = g.user_id
        WHERE g.target_date BETWEEN (${now}::timestamptz)::date
                                AND (${now}::timestamptz)::date + ${maxBefore + 2}::int
          AND g.status NOT IN ('completed', 'abandoned')
          AND g.archived_at IS NULL AND g.deleted_at IS NULL AND u.deleted_at IS NULL
          AND g.id > ${cursor}::uuid
        ORDER BY g.id
        LIMIT ${REMINDER_SCAN_LIMITS.batchSize}`;
      for (const row of rows) {
        const time = minutesToLocalTime(row.minute ?? 9 * 60);
        for (const { daysBefore } of goalReminderSlots(
          row.target,
          time,
          zoneOf(row.tz),
          now.getTime(),
        )) {
          const week = daysBefore > 1;
          await this.send(
            'goals',
            counts,
            row.userId,
            {
              category: 'goals',
              type: week ? 'goal.due_week' : 'goal.due_tomorrow',
              titleKey: week ? 'goalDueWeek.title' : 'goalDueTomorrow.title',
              bodyKey: week ? 'goalDueWeek.body' : 'goalDueTomorrow.body',
              params: { goal: row.title },
              link: `/goals/${row.id}`,
              dedupeKey: reminderDedupeKey.goal(row.id, row.target, daysBefore),
            },
            now,
          );
        }
      }
      if (rows.length < REMINDER_SCAN_LIMITS.batchSize) break;
      cursor = rows.at(-1)!.id;
    }
  }

  // ── Focus: a running (not paused) focus session whose planned time is up ──────────────────────

  private async focus(now: Date, counts: ReminderScanCounts): Promise<void> {
    const graceMs = REMINDER_SCAN_POLICY.graceMinutes * MINUTE_MS;
    // One active session per user at most (partial unique index); bounded by the window.
    const rows = await this.prisma.$queryRaw<
      { id: string; userId: string; startedAt: Date; pausedMs: number; plannedMinutes: number }[]
    >`
      SELECT f.id, f.user_id AS "userId", f.started_at AS "startedAt", f.paused_ms AS "pausedMs",
             f.planned_minutes AS "plannedMinutes"
      FROM focus_sessions f
      JOIN users u ON u.id = f.user_id
      WHERE f.status = 'active' AND f.kind = 'focus' AND f.paused_at IS NULL
        AND u.deleted_at IS NULL
        AND f.started_at
            + f.paused_ms * interval '1 millisecond'
            + f.planned_minutes * interval '1 minute'
            BETWEEN ${new Date(now.getTime() - graceMs)}::timestamptz AND ${now}::timestamptz
      ORDER BY f.id
      LIMIT ${REMINDER_SCAN_LIMITS.batchSize}`;
    for (const row of rows) {
      const end = focusPlannedEnd(row.startedAt.getTime(), row.pausedMs, row.plannedMinutes);
      if (!inReminderWindow(end, now.getTime())) continue;
      await this.send(
        'focus',
        counts,
        row.userId,
        {
          category: 'focus',
          type: 'focus.ended',
          titleKey: 'focusEnded.title',
          bodyKey: 'focusEnded.body',
          link: '/focus',
          dedupeKey: reminderDedupeKey.focus(row.id),
        },
        now,
      );
    }
  }

  // ── Inactivity: opt-in, after N days without a check-in, at most once a week ──────────────────

  private async inactivity(now: Date, counts: ReminderScanCounts): Promise<void> {
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await this.prisma.$queryRaw<
        { userId: string; minute: number; days: number; tz: string | null }[]
      >`
        SELECT s.user_id AS "userId", s.reminder_minute AS minute, s.inactivity_days AS days,
               p.timezone AS tz
        FROM notification_settings s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN user_preferences p ON p.user_id = s.user_id
        WHERE s.inactivity_enabled AND u.deleted_at IS NULL AND s.user_id > ${cursor}::uuid
        ORDER BY s.user_id
        LIMIT ${REMINDER_SCAN_LIMITS.batchSize}`;
      for (const row of rows) {
        const tz = zoneOf(row.tz);
        const [slot] = dailyReminderSlots([minutesToLocalTime(row.minute)], tz, now.getTime());
        if (!slot) continue;
        if (!(await this.isInactive(row.userId, row.days, now))) {
          counts.inactivity.skipped += 1;
          continue;
        }
        await this.send(
          'inactivity',
          counts,
          row.userId,
          {
            category: 'inactivity',
            type: 'inactivity.nudge',
            titleKey: 'inactivityNudge.title',
            bodyKey: 'inactivityNudge.body',
            params: { days: row.days },
            link: '/habits',
            dedupeKey: reminderDedupeKey.inactivity(slot.date),
          },
          now,
        );
      }
      if (rows.length < REMINDER_SCAN_LIMITS.batchSize) break;
      cursor = rows.at(-1)!.userId;
    }
  }

  /**
   * Has active habits, no check-in (or, without any, no new habit) for `days` days, and no nudge
   * in the last {@link REMINDER_SCAN_POLICY.inactivityEveryDays} days.
   */
  private async isInactive(userId: string, days: number, now: Date): Promise<boolean> {
    const since = new Date(now.getTime() - days * DAY_MS);
    const [habits, recentCheckIn, recentNudge] = await Promise.all([
      this.prisma.habit.findMany({
        where: { userId, archivedAt: null, deletedAt: null },
        select: { createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 1,
      }),
      this.prisma.habitOccurrence.findFirst({
        where: { userId, updatedAt: { gt: since } },
        select: { id: true },
      }),
      this.prisma.notification.findFirst({
        where: {
          userId,
          type: 'inactivity.nudge',
          createdAt: {
            gt: new Date(now.getTime() - REMINDER_SCAN_POLICY.inactivityEveryDays * DAY_MS),
          },
        },
        select: { id: true },
      }),
    ]);
    const newest = habits[0];
    if (!newest || recentCheckIn || recentNudge) return false;
    return newest.createdAt <= since;
  }
}

/** `YYYY-MM-DD` moved by `days` (UTC calendar arithmetic on a local date). */
function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}
