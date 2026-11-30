import {
  addDays,
  daysBetween,
  ENGINE_DATE_MAX,
  ENGINE_DATE_MIN,
  localDateAt,
  nextRecurrence,
  toRRule,
} from '@habit/habit-engine';
import type { RecurrenceRule, TaskRecurrence, TaskReminder } from '@habit/shared-types';
import type { DatabaseTransaction } from '../../database/index.js';
import type {
  Prisma,
  Task as TaskRow,
  TaskRecurrenceSeries as SeriesRow,
} from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';

/**
 * Recurring tasks (P4-05, ADR-0044): "next occurrence on completion". A series row holds the rule,
 * the anchor and `latest_date`; only the task standing for `latest_date` hands over, so a retried
 * or concurrent completion (the series row is locked `FOR UPDATE`), or completing an older
 * occurrence again, never creates a second next task. `(recurrence_series_id, recurrence_date)`
 * is unique as a backstop.
 */

/** A stored rule as the contract type (written only after `recurrenceRuleSchema` validated it). */
export function storedRule(rule: Prisma.JsonValue): RecurrenceRule {
  return rule as unknown as RecurrenceRule;
}

/** The series fields of a task → the contract (`null` when not in a series). */
export function toTaskRecurrence(
  series: SeriesRow | null,
  recurrenceDate: Date | null,
): TaskRecurrence | null {
  if (series === null || recurrenceDate === null) return null;
  const rule = storedRule(series.rule);
  const anchorDate = fromDbDate(series.anchorDate);
  const occurrenceDate = fromDbDate(recurrenceDate);
  const active = series.stoppedAt === null && fromDbDate(series.latestDate) === occurrenceDate;
  return {
    seriesId: series.id,
    rule,
    anchorDate,
    occurrenceDate,
    active: active && nextRecurrence(rule, anchorDate, occurrenceDate) !== null,
    nextOccurrenceDate: active
      ? (nextRecurrence(rule, anchorDate, occurrenceDate)?.date ?? null)
      : null,
    rrule: toRRule(rule),
  };
}

/** Stored reminders as the contract type (validated by `taskRemindersSchema` before writing). */
export function storedReminders(value: Prisma.JsonValue): TaskReminder[] {
  return Array.isArray(value) ? (value as unknown as TaskReminder[]) : [];
}

/** Same rule (field by field; lists are stored sorted). */
export function sameRule(a: RecurrenceRule, b: RecurrenceRule): boolean {
  return JSON.stringify(normalise(a)) === JSON.stringify(normalise(b));
}

function normalise(rule: RecurrenceRule): RecurrenceRule {
  return {
    frequency: rule.frequency,
    interval: rule.interval,
    weekdays: rule.weekdays,
    monthDays: rule.monthDays,
    ordinalWeekdays: rule.ordinalWeekdays,
    month: rule.month,
    weekStart: rule.weekStart,
    calendar: rule.calendar,
    count: rule.count,
    until: rule.until,
  };
}

/** Starts a series anchored on `anchorDate` (also its first and latest occurrence). */
export async function createSeries(
  tx: DatabaseTransaction,
  userId: string,
  rule: RecurrenceRule,
  anchorDate: string,
): Promise<SeriesRow> {
  return tx.taskRecurrenceSeries.create({
    data: {
      userId,
      rule: normalise(rule) as unknown as Prisma.InputJsonValue,
      anchorDate: toDbDate(anchorDate),
      latestDate: toDbDate(anchorDate),
    },
  });
}

/** Stops a series (no further occurrences); a stopped series stays stopped. */
export async function stopSeries(
  tx: DatabaseTransaction,
  userId: string,
  seriesId: string,
  now: Date,
): Promise<void> {
  await tx.taskRecurrenceSeries.updateMany({
    where: { id: seriesId, userId, stoppedAt: null },
    data: { stoppedAt: now },
  });
}

/** The user's today in their profile time zone (UTC without preferences). */
async function todayOf(tx: DatabaseTransaction, userId: string, now: Date): Promise<string> {
  const prefs = await tx.userPreference.findUnique({
    where: { userId },
    select: { timezone: true },
  });
  return localDateAt(now, prefs?.timezone ?? 'UTC');
}

const inWindow = (date: string) => date >= ENGINE_DATE_MIN && date <= ENGINE_DATE_MAX;

/**
 * Creates the next occurrence of `task`'s series when `task` is its latest one and the series
 * goes on. The new task copies title, notes, category, goal (unless archived or deleted since),
 * priority, Eisenhower flags (P4-08, ADR-0046), estimate, tags and `before_due` reminders; the checklist comes back unticked; status
 * `todo`, no actual time. Its due date (or start date, when the series counts start dates) is
 * the next occurrence; the other date keeps its distance. Answers the new task's id, or `null`.
 */
export async function handOver(
  tx: DatabaseTransaction,
  userId: string,
  task: TaskRow,
  now: Date,
): Promise<string | null> {
  if (task.recurrenceSeriesId === null || task.recurrenceDate === null) return null;
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM task_recurrence_series
    WHERE id = ${task.recurrenceSeriesId}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  if (locked.length === 0) return null;
  const series = await tx.taskRecurrenceSeries.findUniqueOrThrow({
    where: { id: task.recurrenceSeriesId },
  });
  const occurrenceDate = fromDbDate(task.recurrenceDate);
  if (series.stoppedAt !== null || fromDbDate(series.latestDate) !== occurrenceDate) return null;
  const rule = storedRule(series.rule);
  const today = await todayOf(tx, userId, now);
  const next = nextRecurrence(rule, fromDbDate(series.anchorDate), occurrenceDate, today);
  if (next === null) return null;

  const due = task.dueDate === null ? null : fromDbDate(task.dueDate);
  const start = task.startDate === null ? null : fromDbDate(task.startDate);
  let dueDate: string | null = null;
  let startDate: string | null = null;
  if (due !== null) {
    dueDate = next.date;
    if (start !== null) startDate = addDays(next.date, -daysBetween(start, due));
  } else if (start !== null) {
    startDate = next.date;
  }
  if (startDate !== null && !inWindow(startDate)) startDate = null;

  let goalId = task.goalId;
  if (goalId !== null) {
    const live = await tx.goal.count({
      where: { id: goalId, userId, archivedAt: null, deletedAt: null },
    });
    if (live === 0) goalId = null;
  }
  const reminders = storedReminders(task.reminders).filter((r) => r.kind === 'before_due');
  const [checklist, tagLinks] = await Promise.all([
    tx.taskChecklistItem.findMany({
      where: { taskId: task.id },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }),
    tx.taskTagLink.findMany({ where: { taskId: task.id } }),
  ]);
  const created = await tx.task.create({
    data: {
      userId,
      parentId: null,
      categoryId: task.categoryId,
      goalId,
      title: task.title,
      notes: task.notes,
      status: 'todo',
      priority: task.priority,
      urgent: task.urgent,
      important: task.important,
      startDate: startDate === null ? null : toDbDate(startDate),
      dueDate: dueDate === null ? null : toDbDate(dueDate),
      estimatedMinutes: task.estimatedMinutes,
      actualMinutes: null,
      completedAt: null,
      recurrenceSeriesId: series.id,
      recurrenceDate: toDbDate(next.date),
      reminders: reminders as unknown as Prisma.InputJsonValue,
    },
  });
  if (checklist.length > 0) {
    await tx.taskChecklistItem.createMany({
      data: checklist.map((item, position) => ({
        taskId: created.id,
        userId,
        title: item.title,
        done: false,
        position,
      })),
    });
  }
  if (tagLinks.length > 0) {
    await tx.taskTagLink.createMany({
      data: tagLinks.map((link) => ({ taskId: created.id, tagId: link.tagId, userId })),
    });
  }
  await tx.taskRecurrenceSeries.update({
    where: { id: series.id },
    data: { latestDate: toDbDate(next.date) },
  });
  return created.id;
}
