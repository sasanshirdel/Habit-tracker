import { describe, expect, it } from 'vitest';
import {
  ReviewInputError,
  reviewMetrics,
  reviewPeriod,
  type ReviewBlockInput,
  type ReviewTaskInput,
} from './reviews.js';

const ALL_DAY = Object.fromEntries(
  [1, 2, 3, 4, 5, 6, 7].map((w) => [w, { startMinute: 540, endMinute: 1020 }]),
);

let seq = 0;
function block(partial: Partial<ReviewBlockInput> & { date: string }): ReviewBlockInput {
  seq += 1;
  return {
    id: `b${String(seq).padStart(3, '0')}`,
    startMinute: 540,
    endMinute: 600,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    kind: 'task',
    taskId: null,
    ...partial,
  };
}

function task(partial: Partial<ReviewTaskInput> & { id: string }): ReviewTaskInput {
  return {
    status: 'todo',
    completedOn: null,
    dueDate: null,
    estimatedMinutes: null,
    actualMinutes: null,
    ...partial,
  };
}

describe('reviewPeriod', () => {
  it('is one date for a daily review', () => {
    expect(reviewPeriod('daily', '2030-01-09', 'monday')).toEqual({
      kind: 'daily',
      startDate: '2030-01-09',
      endDate: '2030-01-09',
      dates: ['2030-01-09'],
    });
  });

  it('is the week containing the date, from the week start', () => {
    // 2030-01-09 is a Wednesday.
    expect(reviewPeriod('weekly', '2030-01-09', 'monday').startDate).toBe('2030-01-07');
    expect(reviewPeriod('weekly', '2030-01-09', 'sunday').startDate).toBe('2030-01-06');
    const sat = reviewPeriod('weekly', '2030-01-09', 'saturday');
    expect(sat.startDate).toBe('2030-01-05');
    expect(sat.endDate).toBe('2030-01-11');
    expect(sat.dates).toHaveLength(7);
    // The week start itself starts its own week.
    expect(reviewPeriod('weekly', '2030-01-05', 'saturday').startDate).toBe('2030-01-05');
  });

  it('refuses malformed input', () => {
    expect(() => reviewPeriod('daily', '2030-13-01', 'monday')).toThrow(ReviewInputError);
    expect(() => reviewPeriod('monthly' as never, '2030-01-01', 'monday')).toThrow(
      ReviewInputError,
    );
    expect(() => reviewPeriod('weekly', '2030-01-01', 'friday' as never)).toThrow();
  });
});

describe('reviewMetrics', () => {
  const day = reviewPeriod('daily', '2030-01-09', 'monday');

  it('answers zeros for an empty day', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: [],
      tasks: [],
      availability: ALL_DAY,
    });
    expect(m.planned).toEqual({
      totalMinutes: 0,
      byKind: { task: 0, focus: 0, break: 0, event: 0 },
      blockCount: 0,
      availableMinutes: 480,
    });
    expect(m.plannedTasks.completionRate).toBeNull();
    expect(m.completed).toEqual({ total: 0, planned: 0, unplanned: 0 });
    expect(m.conflicts.total).toBe(0);
    expect(m.referenceDate).toBe('2030-01-09');
  });

  it('splits planned minutes by kind, excluding buffers and other dates', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: [
        block({ date: '2030-01-09', kind: 'focus', startMinute: 540, endMinute: 630 }),
        block({ date: '2030-01-09', kind: 'break', startMinute: 630, endMinute: 645 }),
        block({ date: '2030-01-09', kind: 'event', startMinute: 700, endMinute: 760 }),
        block({
          date: '2030-01-09',
          kind: 'task',
          startMinute: 800,
          endMinute: 830,
          bufferBeforeMinutes: 10,
          bufferAfterMinutes: 10,
        }),
        block({ date: '2030-01-10', kind: 'focus', startMinute: 540, endMinute: 600 }),
      ],
      tasks: [],
      availability: ALL_DAY,
    });
    expect(m.planned.byKind).toEqual({ task: 30, focus: 90, break: 15, event: 60 });
    expect(m.planned.totalMinutes).toBe(195);
    expect(m.planned.blockCount).toBe(4);
    expect(m.days).toEqual([
      { date: '2030-01-09', plannedMinutes: 195, blockCount: 4, completedTasks: 0 },
    ]);
  });

  it('counts planned tasks once each, done by the period end', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-10',
      blocks: [
        block({ date: '2030-01-09', taskId: 'a', startMinute: 540, endMinute: 600 }),
        block({ date: '2030-01-09', taskId: 'a', startMinute: 660, endMinute: 690 }),
        block({ date: '2030-01-09', taskId: 'b', startMinute: 720, endMinute: 780 }),
        block({ date: '2030-01-09', taskId: 'c', startMinute: 800, endMinute: 815 }),
        block({ date: '2030-01-09', taskId: 'd', startMinute: 820, endMinute: 835 }),
        block({ date: '2030-01-09', taskId: 'e', startMinute: 840, endMinute: 855 }),
      ],
      tasks: [
        task({ id: 'a', status: 'completed', completedOn: '2030-01-09' }),
        // Done before the day it was planned for: still meets the plan.
        task({ id: 'b', status: 'completed', completedOn: '2030-01-08' }),
        // Done after the period: not done in this review.
        task({ id: 'c', status: 'completed', completedOn: '2030-01-10' }),
        task({ id: 'd', status: 'cancelled' }),
        // 'e' is missing (purged): not done.
      ],
      availability: ALL_DAY,
    });
    expect(m.plannedTasks).toEqual({
      planned: 5,
      done: 2,
      notDone: 3,
      completionRate: 40,
      doneMinutes: 150,
      notDoneMinutes: 45,
    });
    expect(m.completed).toEqual({ total: 1, planned: 1, unplanned: 0 });
  });

  it('rounds the completion rate down', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: ['x', 'y', 'z'].map((taskId, i) =>
        block({ date: '2030-01-09', taskId, startMinute: 540 + i * 60, endMinute: 570 + i * 60 }),
      ),
      tasks: [
        task({ id: 'x', status: 'completed', completedOn: '2030-01-09' }),
        task({ id: 'y', status: 'completed', completedOn: '2030-01-09' }),
        task({ id: 'z' }),
      ],
      availability: ALL_DAY,
    });
    expect(m.plannedTasks.completionRate).toBe(66);
  });

  it('counts unplanned completions and the estimate gap', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: [block({ date: '2030-01-09', taskId: 'p' })],
      tasks: [
        task({
          id: 'p',
          status: 'completed',
          completedOn: '2030-01-09',
          estimatedMinutes: 60,
          actualMinutes: 90,
        }),
        task({
          id: 'u',
          status: 'completed',
          completedOn: '2030-01-09',
          estimatedMinutes: 30,
          actualMinutes: 20,
        }),
        task({ id: 'v', status: 'completed', completedOn: '2030-01-09', estimatedMinutes: 15 }),
        task({ id: 'w', status: 'completed', completedOn: '2030-01-08', actualMinutes: 5 }),
        // A stale completedOn on a reopened task is ignored.
        task({ id: 'r', status: 'todo', completedOn: '2030-01-09' }),
      ],
      availability: ALL_DAY,
    });
    expect(m.completed).toEqual({ total: 3, planned: 1, unplanned: 2 });
    expect(m.estimates).toEqual({
      count: 2,
      estimatedMinutes: 90,
      actualMinutes: 110,
      differenceMinutes: 20,
    });
    expect(m.days[0]!.completedTasks).toBe(3);
  });

  it('judges overdue open tasks against the earlier of the next day and today', () => {
    const tasks = [
      task({ id: 'a', dueDate: '2030-01-08' }),
      task({ id: 'b', dueDate: '2030-01-09', status: 'in_progress' }),
      task({ id: 'c', dueDate: '2030-01-10' }),
      task({ id: 'd', dueDate: '2030-01-01', status: 'completed', completedOn: '2030-01-02' }),
      task({ id: 'e', dueDate: '2030-01-01', status: 'cancelled' }),
      task({ id: 'f' }),
    ];
    const live = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: [],
      tasks,
      availability: ALL_DAY,
    });
    expect(live.referenceDate).toBe('2030-01-09');
    expect(live.overdueOpen).toBe(1);
    const later = reviewMetrics({
      period: day,
      today: '2030-02-01',
      blocks: [],
      tasks,
      availability: ALL_DAY,
    });
    expect(later.referenceDate).toBe('2030-01-10');
    expect(later.overdueOpen).toBe(2);
  });

  it('counts the planner conflicts of the period by kind', () => {
    const m = reviewMetrics({
      period: day,
      today: '2030-01-09',
      blocks: [
        block({ date: '2030-01-09', kind: 'focus', startMinute: 540, endMinute: 600 }),
        block({ date: '2030-01-09', kind: 'focus', startMinute: 570, endMinute: 630 }),
        block({ date: '2030-01-09', kind: 'event', startMinute: 1080, endMinute: 1140 }),
        block({ date: '2030-01-09', taskId: 'late', startMinute: 700, endMinute: 720 }),
      ],
      tasks: [task({ id: 'late', dueDate: '2030-01-08' })],
      availability: ALL_DAY,
    });
    expect(m.conflicts.byKind).toEqual({
      overlap: 1,
      buffer_overlap: 0,
      outside_availability: 1,
      over_capacity: 0,
      past_due: 1,
    });
    expect(m.conflicts.total).toBe(3);
  });

  it('covers every date of a week', () => {
    const week = reviewPeriod('weekly', '2030-01-09', 'saturday');
    const m = reviewMetrics({
      period: week,
      today: '2030-01-20',
      blocks: [
        block({ date: '2030-01-05', kind: 'focus' }),
        block({ date: '2030-01-11', taskId: 't' }),
        block({ date: '2030-01-12', kind: 'focus' }),
      ],
      tasks: [task({ id: 't', status: 'completed', completedOn: '2030-01-11' })],
      availability: { 1: { startMinute: 540, endMinute: 600 } },
    });
    expect(m.days.map((d) => d.date)).toEqual(week.dates);
    expect(m.planned.totalMinutes).toBe(120);
    expect(m.planned.availableMinutes).toBe(60);
    expect(m.plannedTasks.completionRate).toBe(100);
    expect(m.days[6]).toEqual({
      date: '2030-01-11',
      plannedMinutes: 60,
      blockCount: 1,
      completedTasks: 1,
    });
  });

  it('refuses malformed input', () => {
    const base = { period: day, today: '2030-01-09', blocks: [], availability: ALL_DAY };
    expect(() => reviewMetrics({ ...base, tasks: [task({ id: 'a' }), task({ id: 'a' })] })).toThrow(
      ReviewInputError,
    );
    expect(() => reviewMetrics({ ...base, today: 'nope', tasks: [] })).toThrow(ReviewInputError);
    expect(() =>
      reviewMetrics({
        ...base,
        tasks: [],
        blocks: [block({ date: '2030-01-09', startMinute: 600, endMinute: 540 })],
      }),
    ).toThrow(ReviewInputError);
  });
});
