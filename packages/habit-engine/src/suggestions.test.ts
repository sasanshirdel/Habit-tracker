import { describe, expect, it } from 'vitest';
import { PlannerInputError, type PlannerAvailability } from './planner.js';
import {
  checkSuggestionApply,
  historyFactor,
  rankSuggestionTasks,
  suggestDaySchedule,
  suggestionDuration,
  suggestionReasons,
  type SuggestionInput,
  type SuggestionTaskInput,
} from './suggestions.js';

// 2030-01-07 is a Monday (ISO weekday 1).
const DATE = '2030-01-07';
const NINE_TO_FIVE: PlannerAvailability = Object.fromEntries(
  [1, 2, 3, 4, 5, 6, 7].map((d) => [d, { startMinute: 540, endMinute: 1020 }]),
);

function task(id: string, over: Partial<SuggestionTaskInput> = {}): SuggestionTaskInput {
  return {
    id,
    title: `Task ${id}`,
    status: 'todo',
    priority: 'medium',
    dueDate: null,
    urgent: null,
    important: null,
    estimatedMinutes: 30,
    ...over,
  };
}

function input(over: Partial<SuggestionInput> = {}): SuggestionInput {
  return {
    date: DATE,
    today: '2030-01-06',
    nowMinute: 0,
    availability: NINE_TO_FIVE,
    blocks: [],
    tasks: [],
    bufferAfterMinutes: 0,
    ...over,
  };
}

describe('historyFactor', () => {
  it('needs three samples with both times', () => {
    expect(historyFactor([])).toBeNull();
    expect(
      historyFactor([
        { estimatedMinutes: 30, actualMinutes: 60 },
        { estimatedMinutes: 30, actualMinutes: null },
        { estimatedMinutes: 0, actualMinutes: 20 },
        { estimatedMinutes: 30, actualMinutes: 45 },
      ]),
    ).toBeNull();
  });

  it('is total actual over total estimate, clamped to 0.5..2', () => {
    const three = (e: number, a: number) =>
      Array.from({ length: 3 }, () => ({ estimatedMinutes: e, actualMinutes: a }));
    expect(historyFactor(three(60, 75))).toBe(1.25);
    expect(historyFactor(three(10, 100))).toBe(2);
    expect(historyFactor(three(100, 10))).toBe(0.5);
  });
});

describe('suggestionDuration', () => {
  it('uses 30 minutes without an estimate and rounds up to 15', () => {
    expect(suggestionDuration(null, 1.5)).toEqual({ minutes: 30, source: 'default' });
    expect(suggestionDuration(20, null)).toEqual({ minutes: 30, source: 'estimate' });
    expect(suggestionDuration(5, null)).toEqual({ minutes: 15, source: 'estimate' });
    expect(suggestionDuration(40, 1.5)).toEqual({ minutes: 60, source: 'estimate_adjusted' });
    expect(suggestionDuration(40, 1)).toEqual({ minutes: 45, source: 'estimate' });
  });
});

describe('ranking', () => {
  it('orders by tier, priority, progress, due date, then id', () => {
    const tasks = [
      task('z-plain-low', { priority: 'low' }),
      task('y-plain-critical', { priority: 'critical' }),
      task('x-important', { important: true, urgent: false }),
      task('w-soon', { dueDate: '2030-01-09' }),
      task('v-do-first', { urgent: true, important: true }),
      task('u-today', { dueDate: DATE }),
      task('t-overdue', { dueDate: '2030-01-01', priority: 'low' }),
      task('s-progress', { status: 'in_progress' }),
      task('r-plain-b'),
      task('q-plain-a'),
    ];
    expect(rankSuggestionTasks(tasks, DATE).map((r) => r.task.id)).toEqual([
      't-overdue',
      'u-today',
      'v-do-first',
      'w-soon',
      'x-important',
      'y-plain-critical',
      's-progress',
      'q-plain-a',
      'r-plain-b',
      'z-plain-low',
    ]);
  });

  it('explains each task in words-ready codes', () => {
    expect(
      suggestionReasons(
        task('a', {
          dueDate: '2030-01-01',
          urgent: true,
          important: true,
          priority: 'high',
          status: 'in_progress',
        }),
        DATE,
      ),
    ).toEqual(['overdue', 'do_first', 'high_priority', 'in_progress']);
    expect(suggestionReasons(task('b', { dueDate: '2030-01-11' }), DATE)).toEqual([]);
    expect(suggestionReasons(task('c', { dueDate: '2030-01-10' }), DATE)).toEqual(['due_soon']);
  });
});

describe('suggestDaySchedule', () => {
  it('fills free gaps first-fit around fixed blocks, in rank order', () => {
    const result = suggestDaySchedule(
      input({
        blocks: [
          {
            id: 'b1',
            startMinute: 600,
            endMinute: 660,
            bufferBeforeMinutes: 0,
            bufferAfterMinutes: 0,
          },
        ],
        tasks: [
          task('a', { estimatedMinutes: 90 }),
          task('b', { estimatedMinutes: 60, dueDate: DATE }),
          task('c', { estimatedMinutes: 45, priority: 'high' }),
        ],
      }),
    );
    expect(result.blocks.map((b) => [b.taskId, b.startMinute, b.endMinute])).toEqual([
      ['b', 540, 600],
      ['c', 660, 705],
      ['a', 705, 795],
    ]);
    expect(result.blocks[0]!.reasons).toEqual(['due_today']);
    expect(result.unfit).toEqual([]);
    expect(result.totals).toEqual({
      availableMinutes: 480,
      existingPlannedMinutes: 60,
      suggestedMinutes: 195,
      freeMinutesAfter: 225,
      consideredTasks: 3,
      alreadyPlannedTasks: 0,
    });
  });

  it('keeps buffers clear of other blocks and inside the window', () => {
    const result = suggestDaySchedule(
      input({
        availability: { 1: { startMinute: 540, endMinute: 720 } },
        blocks: [
          {
            id: 'b1',
            startMinute: 600,
            endMinute: 615,
            bufferBeforeMinutes: 10,
            bufferAfterMinutes: 0,
          },
        ],
        bufferBeforeMinutes: 5,
        bufferAfterMinutes: 5,
        tasks: [task('a', { estimatedMinutes: 30 }), task('b', { estimatedMinutes: 30 })],
      }),
    );
    // b1 reserves [590, 615). a: first grid start ≥ 540 + 5 is 555, reserving [550, 590).
    // b: 570..615 would reserve into b1 or its buffer; 630 reserves [625, 665).
    expect(result.blocks.map((b) => [b.taskId, b.startMinute, b.endMinute])).toEqual([
      ['a', 555, 585],
      ['b', 630, 660],
    ]);
  });

  it('never schedules into the past on today', () => {
    const result = suggestDaySchedule(input({ today: DATE, nowMinute: 601, tasks: [task('a')] }));
    expect(result.earliestStartMinute).toBe(615);
    expect(result.blocks[0]!.startMinute).toBe(615);
  });

  it('answers nothing for a past day, a day off, an over day or a full day', () => {
    expect(
      suggestDaySchedule(input({ today: '2030-01-08', tasks: [task('a')] })).unfit[0]!.reason,
    ).toBe('day_past');
    expect(
      suggestDaySchedule(input({ today: DATE, nowMinute: 1010, tasks: [task('a')] })).unfit[0]!
        .reason,
    ).toBe('day_past');
    expect(
      suggestDaySchedule(input({ availability: { 1: null }, tasks: [task('a')] })).unfit[0]!.reason,
    ).toBe('day_unavailable');
    const full = Array.from({ length: 50 }, (_, i) => ({
      id: `b${i}`,
      startMinute: i * 15,
      endMinute: i * 15 + 15,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
    }));
    expect(suggestDaySchedule(input({ blocks: full, tasks: [task('a')] })).unfit[0]!.reason).toBe(
      'block_limit',
    );
  });

  it('reports too long and no room, and never overbooks capacity', () => {
    const result = suggestDaySchedule(
      input({
        availability: { 1: { startMinute: 540, endMinute: 660 } },
        tasks: [
          task('a', { estimatedMinutes: 600, dueDate: DATE }),
          task('b', { estimatedMinutes: 90, priority: 'high' }),
          task('c', { estimatedMinutes: 45 }),
          task('d', { estimatedMinutes: 30 }),
        ],
      }),
    );
    expect(result.blocks.map((b) => b.taskId)).toEqual(['b', 'd']);
    expect(result.unfit.map((u) => [u.taskId, u.reason])).toEqual([
      ['a', 'too_long'],
      ['c', 'no_room'],
    ]);
    expect(result.totals.freeMinutesAfter).toBe(0);
  });

  it('skips tasks already planned that day and closed tasks', () => {
    const result = suggestDaySchedule(
      input({
        blocks: [
          {
            id: 'b1',
            taskId: 'a',
            startMinute: 540,
            endMinute: 570,
            bufferBeforeMinutes: 0,
            bufferAfterMinutes: 0,
          },
        ],
        tasks: [task('a'), task('b', { status: 'completed' }), task('c')],
      }),
    );
    expect(result.blocks.map((b) => b.taskId)).toEqual(['c']);
    expect(result.totals.consideredTasks).toBe(1);
    expect(result.totals.alreadyPlannedTasks).toBe(1);
  });

  it('applies the history factor to estimates only', () => {
    const result = suggestDaySchedule(
      input({
        historyFactor: 1.5,
        tasks: [task('a', { estimatedMinutes: 60 }), task('b', { estimatedMinutes: null })],
      }),
    );
    expect(result.historyFactor).toBe(1.5);
    expect(
      result.blocks.map((b) => [b.taskId, b.durationMinutes, b.durationSource]).sort(),
    ).toEqual([
      ['a', 90, 'estimate_adjusted'],
      ['b', 30, 'default'],
    ]);
  });

  it('defaults to a 5-minute buffer after each proposal', () => {
    const { bufferAfterMinutes: _drop, ...rest } = input({ tasks: [task('a'), task('b')] });
    const result = suggestDaySchedule(rest);
    expect(result.blocks.map((b) => [b.startMinute, b.bufferAfterMinutes])).toEqual([
      [540, 5],
      [585, 5],
    ]);
  });

  it('rejects malformed input', () => {
    expect(() => suggestDaySchedule(input({ date: '2030-13-01' }))).toThrow(PlannerInputError);
    expect(() => suggestDaySchedule(input({ nowMinute: -1 }))).toThrow(PlannerInputError);
    expect(() => suggestDaySchedule(input({ bufferAfterMinutes: 241 }))).toThrow(PlannerInputError);
  });
});

describe('checkSuggestionApply', () => {
  const base = {
    date: DATE,
    today: '2030-01-06',
    nowMinute: 0,
    availability: NINE_TO_FIVE,
    blocks: [
      { id: 'b1', startMinute: 600, endMinute: 660, bufferBeforeMinutes: 0, bufferAfterMinutes: 0 },
    ],
  };
  const p = (taskId: string, start: number, end: number, after = 0) => ({
    taskId,
    startMinute: start,
    endMinute: end,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: after,
  });

  it('accepts a clean proposal', () => {
    expect(
      checkSuggestionApply({ ...base, proposals: [p('a', 540, 600), p('b', 660, 720)] }),
    ).toEqual([]);
  });

  it('flags every rule it breaks', () => {
    expect(
      checkSuggestionApply({
        ...base,
        today: DATE,
        nowMinute: 700,
        proposals: [p('a', 540, 615), p('a', 1005, 1035), p('c', 722, 750)],
      }),
    ).toEqual([
      { kind: 'past', index: 0 },
      { kind: 'overlap', index: 0 },
      { kind: 'outside_availability', index: 1 },
      { kind: 'duplicate_task', index: 1 },
      { kind: 'grid', index: 2 },
    ]);
  });

  it('flags a buffer running into another block and over capacity', () => {
    expect(checkSuggestionApply({ ...base, proposals: [p('a', 570, 600, 0)] })).toEqual([]);
    expect(
      checkSuggestionApply({
        ...base,
        proposals: [{ ...p('a', 570, 600), bufferAfterMinutes: 5 }],
      }),
    ).toEqual([{ kind: 'overlap', index: 0 }]);
    expect(
      checkSuggestionApply({
        ...base,
        availability: { 1: { startMinute: 540, endMinute: 720 } },
        blocks: [
          {
            id: 'b1',
            startMinute: 0,
            endMinute: 60,
            bufferBeforeMinutes: 0,
            bufferAfterMinutes: 0,
          },
        ],
        proposals: [p('a', 540, 690)],
      }),
    ).toEqual([{ kind: 'over_capacity' }]);
  });
});
