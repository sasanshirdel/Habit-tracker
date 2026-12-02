import {
  addDays,
  localDateAt,
  metricsRecordRanges,
  zonedInstant,
  type AnalyticsInput,
} from '@habit/habit-engine';
import type { DatabaseTransaction } from '../../database/index.js';
import {
  engineHabitOf,
  fromDbDate,
  loadHabitFacts,
  toDbDate,
  type ScheduleContext,
} from '../habits/index.js';

/**
 * Reads one user's data for the metric registry (P6-01, ADR-0055) — only `userId`'s rows, through
 * the given transaction, with the columns the engine needs. `range` is the span of the periods to
 * compute (`to` ≤ today); habit records cover each habit's streak history up to today
 * (`metricsRecordRanges`, at most five years), goals and tasks are read whole (non-deleted),
 * focus blocks only where they touch the range.
 */
export async function loadAnalyticsInput(
  tx: DatabaseTransaction,
  userId: string,
  context: ScheduleContext,
  range: { from: string; to: string },
): Promise<AnalyticsInput> {
  const { timeZone, today, weekStart, calendar } = context;
  const local = (at: Date | null): string | null =>
    at === null ? null : localDateAt(at, timeZone);

  // ── habits ────────────────────────────────────────────────────────────────────────────────
  const habitRows = await tx.habit.findMany({
    where: { userId, deletedAt: null, startsOn: { lte: toDbDate(range.to) } },
    orderBy: { id: 'asc' },
  });
  const habits: AnalyticsInput['habits'][number][] = [];
  for (const row of habitRows) {
    const facts = await loadHabitFacts(tx, row, timeZone);
    const base = { ...engineHabitOf(facts), habitType: row.type };
    const spans = metricsRecordRanges({
      ...base,
      today,
      range: { from: range.from, to: range.to },
    });
    const records =
      spans.length === 0
        ? []
        : await tx.habitOccurrence.findMany({
            where: {
              habitId: row.id,
              userId,
              OR: spans.map((s) => ({
                localDate: { gte: toDbDate(s.from), lte: toDbDate(s.to) },
              })),
            },
            select: { localDate: true, value: true, skipped: true },
            orderBy: { localDate: 'asc' },
          });
    habits.push({
      id: row.id,
      ...base,
      records: records.map((r) => ({
        localDate: fromDbDate(r.localDate),
        value: r.value === null ? null : r.value.toNumber(),
        skipped: r.skipped,
      })),
    });
  }

  // ── goals ─────────────────────────────────────────────────────────────────────────────────
  const goalRows = await tx.goal.findMany({
    where: { userId, deletedAt: null, startDate: { lte: toDbDate(range.to) } },
    select: {
      id: true,
      status: true,
      startDate: true,
      targetDate: true,
      targetValue: true,
      targetUnit: true,
      completedAt: true,
      archivedAt: true,
      progressEntries: {
        where: { userId, entryDate: { lte: toDbDate(range.to) } },
        select: { id: true, kind: true, amount: true, entryDate: true, replacesId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      milestones: { where: { userId }, select: { done: true, completedAt: true } },
    },
    orderBy: { id: 'asc' },
  });
  const goals = goalRows.map((g) => ({
    id: g.id,
    status: g.status,
    startDate: fromDbDate(g.startDate),
    targetDate: g.targetDate === null ? null : fromDbDate(g.targetDate),
    targetValue: g.targetValue === null ? null : g.targetValue.toNumber(),
    targetUnit: g.targetUnit,
    completedOn: local(g.completedAt),
    archivedOn: local(g.archivedAt),
    entries: g.progressEntries.map((e) => ({
      id: e.id,
      kind: e.kind,
      amount: e.amount === null ? null : e.amount.toNumber(),
      date: fromDbDate(e.entryDate),
      replacesId: e.replacesId,
    })),
    // A milestone done without a stored time (older rows) counts from the goal's start.
    milestones: g.milestones.map((m) => ({
      completedOn: m.done ? (local(m.completedAt) ?? fromDbDate(g.startDate)) : null,
    })),
  }));

  // ── tasks and focus: instants of the range in the profile time zone ───────────────────────
  const windowStart = new Date(zonedInstant(addDays(range.from, -1), '00:00', timeZone));
  const windowEnd = new Date(zonedInstant(addDays(range.to, 2), '00:00', timeZone));
  const taskRows = await tx.task.findMany({
    where: {
      userId,
      deletedAt: null,
      OR: [
        { completedAt: { gte: windowStart, lt: windowEnd } },
        { dueDate: { lte: toDbDate(range.to) } },
      ],
    },
    select: {
      id: true,
      status: true,
      createdAt: true,
      dueDate: true,
      completedAt: true,
      archivedAt: true,
    },
    orderBy: { id: 'asc' },
  });
  const tasks = taskRows.map((t) => ({
    id: t.id,
    status: t.status,
    createdOn: localDateAt(t.createdAt, timeZone),
    dueDate: t.dueDate === null ? null : fromDbDate(t.dueDate),
    completedOn: local(t.completedAt),
    archivedOn: local(t.archivedAt),
  }));
  const focusRows = await tx.focusSession.findMany({
    where: {
      userId,
      kind: 'focus',
      status: { in: ['completed', 'abandoned'] },
      startedAt: { lt: windowEnd },
      endedAt: { gte: windowStart },
    },
    select: {
      id: true,
      kind: true,
      status: true,
      startedAt: true,
      endedAt: true,
      plannedMinutes: true,
      actualSeconds: true,
      taskId: true,
      goalId: true,
    },
    orderBy: { id: 'asc' },
  });
  return {
    today,
    timeZone,
    weekStart,
    calendar,
    habits,
    goals,
    tasks,
    focusSegments: focusRows.map((r) => ({
      ...r,
      startedAt: r.startedAt.getTime(),
      endedAt: r.endedAt?.getTime() ?? null,
    })),
  };
}
