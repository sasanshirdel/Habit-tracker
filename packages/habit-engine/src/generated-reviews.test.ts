import { describe, expect, it } from 'vitest';
import type { HabitScheduleRule } from '@habit/shared-types';
import type {
  AnalyticsGoalInput,
  AnalyticsHabitInput,
  AnalyticsInput,
  AnalyticsTaskInput,
} from './analytics.js';
import { addDays } from './dates.js';
import {
  buildGeneratedReview,
  dueGeneratedReviewPeriods,
  GENERATED_REVIEW_RULES_VERSION,
  generatedReviewPeriod,
} from './generated-reviews.js';

// Backlog P6-06 (ADR-0060): golden cases. Tehran account (Solar Hijri months, weeks from
// Saturday). The reviewed week is Saturday 2026-03-07 … Friday 2026-03-13; the previous week is
// 2026-02-28 … 2026-03-06.

const TEHRAN = { weekStart: 'saturday', calendar: 'solar_hijri' } as const;
const WEEK = { start: '2026-03-07', end: '2026-03-13' };
const PREV = { start: '2026-02-28', end: '2026-03-06' };

function dates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function habit(
  id: string,
  startsOn: string,
  done: readonly string[],
  schedule: HabitScheduleRule = { kind: 'daily' },
): AnalyticsHabitInput {
  return {
    id,
    habitType: schedule.kind === 'times_per_period' ? 'frequency' : 'binary',
    startsOn,
    endsOn: null,
    archivedOn: null,
    versions: [
      {
        id: `${id}-v1`,
        effectiveFrom: startsOn,
        effectiveTo: null,
        schedule,
        target: null,
        graceDays: 0,
        weekStart: 'saturday',
        calendar: 'solar_hijri',
      },
    ],
    pauses: [],
    records: done.map((localDate) => ({ localDate, value: 1, skipped: false })),
  };
}

function task(id: string, over: Partial<AnalyticsTaskInput> = {}): AnalyticsTaskInput {
  return {
    id,
    status: 'todo',
    createdOn: '2026-01-01',
    dueDate: null,
    completedOn: null,
    archivedOn: null,
    ...over,
  };
}

function goal(id: string, over: Partial<AnalyticsGoalInput> = {}): AnalyticsGoalInput {
  return {
    id,
    status: 'in_progress',
    startDate: '2026-03-01',
    targetDate: '2026-03-30',
    targetValue: 100,
    targetUnit: 'pages',
    completedOn: null,
    archivedOn: null,
    entries: [],
    milestones: [],
    ...over,
  };
}

function input(parts: Partial<AnalyticsInput> = {}): AnalyticsInput {
  return {
    today: '2026-04-01',
    timeZone: 'Asia/Tehran',
    ...TEHRAN,
    habits: [],
    goals: [],
    tasks: [],
    focusSegments: [],
    ...parts,
  };
}

describe('generated review periods', () => {
  it('weeks follow the week start; months follow the calendar', () => {
    expect(generatedReviewPeriod('2026-03-10', 'weekly', TEHRAN)).toEqual(WEEK);
    expect(
      generatedReviewPeriod('2026-03-10', 'weekly', { weekStart: 'monday', calendar: 'gregorian' }),
    ).toEqual({ start: '2026-03-09', end: '2026-03-15' });
    // Esfand 1404 ends on 2026-03-20; Farvardin 1405 starts on Nowruz, 2026-03-21.
    expect(generatedReviewPeriod('2026-03-10', 'monthly', TEHRAN)).toEqual({
      start: '2026-02-20',
      end: '2026-03-20',
    });
    expect(generatedReviewPeriod('2026-03-21', 'monthly', TEHRAN)).toEqual({
      start: '2026-03-21',
      end: '2026-04-20',
    });
    expect(
      generatedReviewPeriod('2026-02-10', 'monthly', {
        weekStart: 'monday',
        calendar: 'gregorian',
      }),
    ).toEqual({ start: '2026-02-01', end: '2026-02-28' });
  });

  it('due periods: closed only, newest last, capped, not before the account, not overlapping', () => {
    const base = { ...TEHRAN, max: 4, notBefore: '2026-01-01', after: null };
    // Today is Saturday 2026-03-14: the week to Friday 13 March is closed.
    expect(dueGeneratedReviewPeriods('weekly', '2026-03-14', base).at(-1)).toEqual(WEEK);
    // Friday 13 March: that week is still running.
    expect(dueGeneratedReviewPeriods('weekly', '2026-03-13', base).at(-1)).toEqual(PREV);
    expect(dueGeneratedReviewPeriods('weekly', '2026-03-14', base)).toHaveLength(4);
    expect(
      dueGeneratedReviewPeriods('weekly', '2026-03-14', { ...base, notBefore: '2026-03-05' }),
    ).toEqual([PREV, WEEK]);
    expect(dueGeneratedReviewPeriods('weekly', '2026-03-14', { ...base, after: PREV.end })).toEqual(
      [WEEK],
    );
    expect(dueGeneratedReviewPeriods('weekly', '2026-03-14', { ...base, after: WEEK.end })).toEqual(
      [],
    );
    // A switch to Monday weeks after a stored Saturday week: the overlapping Monday week is skipped.
    expect(
      dueGeneratedReviewPeriods('weekly', '2026-03-23', {
        weekStart: 'monday',
        calendar: 'solar_hijri',
        max: 4,
        notBefore: '2026-01-01',
        after: WEEK.end,
      }),
    ).toEqual([{ start: '2026-03-16', end: '2026-03-22' }]);
    expect(dueGeneratedReviewPeriods('monthly', '2026-03-21', { ...base, max: 2 })).toEqual([
      { start: '2026-01-21', end: '2026-02-19' },
      { start: '2026-02-20', end: '2026-03-20' },
    ]);
  });
});

describe('buildGeneratedReview', () => {
  it('empty period: no data gives an empty review with the full shape', () => {
    const r = buildGeneratedReview(input(), 'weekly', WEEK);
    expect(r).toMatchObject({
      rulesVersion: GENERATED_REVIEW_RULES_VERSION,
      kind: 'weekly',
      period: WEEK,
      previous: PREV,
      asOf: '2026-03-14',
      empty: true,
      nextActions: [],
    });
    expect(r.consistency.completionRate).toBeNull();
    expect(r.consistency.weekdays).toHaveLength(7);
    expect(r.challenges.weakWeekday).toBeNull();
  });

  it('refuses a period that is not a whole week of the settings', () => {
    expect(() =>
      buildGeneratedReview(input(), 'weekly', { start: '2026-03-09', end: '2026-03-15' }),
    ).toThrow(/whole week or month/);
  });

  it('achievements, challenges, consistency and the change against the previous week', () => {
    const hi = habit('h-high', '2026-02-01', [...dates(PREV.start, WEEK.end)]);
    const lo = habit('h-low', '2026-02-01', ['2026-03-07', ...dates(PREV.start, PREV.end)]);
    const r = buildGeneratedReview(input({ habits: [lo, hi] }), 'weekly', WEEK);
    expect(r.empty).toBe(false);
    expect(r.achievements.habits).toEqual([
      { habitId: 'h-high', completed: 7, missed: 0, rate: 1 },
    ]);
    expect(r.challenges.habits).toEqual([
      { habitId: 'h-low', completed: 1, missed: 6, rate: 0.1429 },
    ]);
    expect(r.achievements.streaks).toEqual([{ habitId: 'h-high', unit: 'day', length: 14 }]);
    expect(r.consistency).toMatchObject({
      completed: 8,
      missed: 6,
      completionRate: 0.5714,
      previousCompletionRate: 1,
      change: -0.4286,
      consistency: 0.5714,
    });
    // Friday (ISO 5) … : every weekday has one completed (h-high) and only Saturday has two.
    expect(r.consistency.weekdays.find((w) => w.weekday === 6)).toEqual({
      weekday: 6,
      completed: 2,
      missed: 0,
      rate: 1,
    });
    // The low habit's low_completion insight (8 judged over the closed weeks) gives the action;
    // the filler for the same habit is a duplicate and dropped.
    expect(r.nextActions).toEqual([
      { type: 'review_habit', source: 'insight', habitId: 'h-low', goalId: null, weekday: null },
    ]);
  });

  it('tie-breaks: equal rates sort by more completions, then by id', () => {
    const a = habit('h-b', '2026-02-01', dates(WEEK.start, WEEK.end));
    const b = habit('h-a', '2026-02-01', dates(WEEK.start, WEEK.end));
    const r = buildGeneratedReview(input({ habits: [a, b] }), 'weekly', WEEK);
    expect(r.achievements.habits.map((h) => h.habitId)).toEqual(['h-a', 'h-b']);
  });

  it('weak weekday: a weekday 0.3 or more below the others', () => {
    // Daily habit done every day of four weeks except Tuesdays (ISO 2).
    const month = generatedReviewPeriod('2026-03-01', 'monthly', {
      weekStart: 'monday',
      calendar: 'gregorian',
    });
    const done = dates(month.start, month.end).filter(
      (d) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 2,
    );
    const h = { ...habit('h1', '2026-01-01', done) };
    h.versions = [{ ...h.versions[0]!, weekStart: 'monday', calendar: 'gregorian' }];
    const r = buildGeneratedReview(
      input({ weekStart: 'monday', calendar: 'gregorian', timeZone: 'UTC', habits: [h] }),
      'monthly',
      month,
    );
    expect(month).toEqual({ start: '2026-03-01', end: '2026-03-31' });
    expect(r.challenges.weakWeekday).toEqual({ weekday: 2, rate: 0, otherRate: 1, gap: 1 });
    expect(r.achievements.habits[0]).toMatchObject({ habitId: 'h1', completed: 26, missed: 5 });
  });

  it('goals: completed, milestones, progress status and the off-track next action', () => {
    const goals = [
      goal('g-done', { status: 'completed', completedOn: '2026-03-10' }),
      goal('g-off', {
        entries: [{ id: 'e1', kind: 'record', amount: 5, date: '2026-03-02', replacesId: null }],
        milestones: [{ completedOn: '2026-03-08' }, { completedOn: null }],
      }),
      goal('g-on', {
        entries: [{ id: 'e2', kind: 'record', amount: 90, date: '2026-03-02', replacesId: null }],
      }),
      goal('g-none', { targetDate: null, targetValue: null }),
    ];
    const r = buildGeneratedReview(input({ goals }), 'weekly', WEEK);
    expect(r.achievements.goalsCompleted).toEqual([
      { goalId: 'g-done', completedOn: '2026-03-10' },
    ]);
    expect(r.achievements.milestones).toEqual([{ goalId: 'g-off', count: 1 }]);
    expect(r.goals).toEqual([
      { goalId: 'g-none', progress: null, status: 'no_target', targetDate: null },
      { goalId: 'g-off', progress: 0.05, status: 'off_track', targetDate: '2026-03-30' },
      { goalId: 'g-on', progress: 0.9, status: 'on_track', targetDate: '2026-03-30' },
    ]);
    expect(r.challenges.offTrackGoals.map((g) => g.goalId)).toEqual(['g-off']);
    expect(r.nextActions).toEqual([
      { type: 'review_goal', source: 'rule', habitId: null, goalId: 'g-off', weekday: null },
    ]);
  });

  it('tasks: completed in the period and overdue as of the day after', () => {
    const tasks = [
      task('t-done', { status: 'completed', completedOn: '2026-03-08', dueDate: '2026-03-09' }),
      task('t-late', { dueDate: '2026-03-12' }),
      task('t-due-asof', { dueDate: '2026-03-14' }),
      task('t-cancel', { status: 'cancelled', dueDate: '2026-03-10' }),
      task('t-after', { status: 'completed', completedOn: '2026-03-14', dueDate: '2026-03-11' }),
    ];
    const r = buildGeneratedReview(input({ tasks }), 'weekly', WEEK);
    expect(r.achievements.tasksCompleted).toBe(1);
    expect(r.achievements.taskIds).toEqual(['t-done']);
    expect(r.challenges.overdueTasks).toBe(2);
    expect(r.challenges.overdueTaskIds).toEqual(['t-after', 't-late']);
    expect(r.nextActions[0]).toEqual({
      type: 'finish_overdue_tasks',
      source: 'rule',
      habitId: null,
      goalId: null,
      weekday: null,
    });
  });

  it('next actions: insights first in rule order, then fillers, deduplicated, at most three', () => {
    // A habit missed for weeks gives a low_completion insight → review_habit (insight) for it;
    // the filler for the same habit is dropped as a duplicate.
    const lo = habit('h-low', '2025-12-01', []);
    const tasks = [task('t-late', { dueDate: '2026-03-01' })];
    const goals = [goal('g-off')];
    const r = buildGeneratedReview(input({ habits: [lo], tasks, goals }), 'weekly', WEEK);
    expect(r.nextActions.map((a) => [a.type, a.source, a.habitId ?? a.goalId])).toEqual([
      ['review_habit', 'insight', 'h-low'],
      ['finish_overdue_tasks', 'rule', null],
      ['review_goal', 'rule', 'g-off'],
    ]);
  });

  it('focus time counts toward achievements and makes the review non-empty', () => {
    const r = buildGeneratedReview(
      input({
        focusSegments: [
          {
            id: 'f1',
            kind: 'focus',
            status: 'completed',
            startedAt: Date.parse('2026-03-09T06:00:00.000Z'),
            endedAt: Date.parse('2026-03-09T06:25:00.000Z'),
            plannedMinutes: 25,
            actualSeconds: 1500,
            taskId: null,
            goalId: null,
          },
        ],
      }),
      'weekly',
      WEEK,
    );
    expect(r.empty).toBe(false);
    expect(r.achievements.focusSeconds).toBe(1500);
  });

  it('is deterministic: the same input gives the same payload', () => {
    const hi = habit('h-high', '2026-02-01', dates(PREV.start, WEEK.end));
    const a = buildGeneratedReview(input({ habits: [hi] }), 'weekly', WEEK);
    const b = buildGeneratedReview(input({ habits: [hi], today: '2027-01-01' }), 'weekly', WEEK);
    expect(b).toEqual(a);
  });
});
