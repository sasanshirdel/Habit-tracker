/** Unit tests of the planner conflict engine (P4-07, ADR-0045). */
import { describe, expect, it } from 'vitest';
import {
  analyzePlanner,
  assertPlannerBlock,
  firstFreeStart,
  plannedMinutesOf,
  PlannerInputError,
  reservedRange,
  shiftWithinDay,
  snapMinutes,
  type PlannerAvailability,
  type PlannerBlockInput,
} from './planner.js';

// 2030-01-07 is a Monday.
const MON = '2030-01-07';
const TUE = '2030-01-08';
const NINE_TO_FIVE: PlannerAvailability = {
  1: { startMinute: 540, endMinute: 1020 },
  2: { startMinute: 540, endMinute: 1020 },
  3: { startMinute: 540, endMinute: 1020 },
  4: { startMinute: 540, endMinute: 1020 },
  5: { startMinute: 540, endMinute: 1020 },
  6: null,
};

const block = (id: string, start: number, end: number, extra: Partial<PlannerBlockInput> = {}) => ({
  id,
  date: MON,
  startMinute: start,
  endMinute: end,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  ...extra,
});

describe('analyzePlanner', () => {
  it('summarises available, planned and free minutes per day', () => {
    const result = analyzePlanner({
      dates: [MON, TUE, '2030-01-12'],
      blocks: [block('a', 600, 660, { bufferBeforeMinutes: 10, bufferAfterMinutes: 5 })],
      availability: NINE_TO_FIVE,
    });
    expect(result.days).toEqual([
      {
        date: MON,
        weekday: 1,
        window: { startMinute: 540, endMinute: 1020 },
        availableMinutes: 480,
        plannedMinutes: 75,
        freeMinutes: 405,
        overCapacity: false,
      },
      expect.objectContaining({ date: TUE, plannedMinutes: 0, freeMinutes: 480 }),
      expect.objectContaining({
        date: '2030-01-12',
        weekday: 6,
        window: null,
        availableMinutes: 0,
      }),
    ]);
    expect(result.conflicts).toEqual([]);
  });

  it('flags overlapping blocks, and touching blocks are fine', () => {
    const { conflicts } = analyzePlanner({
      dates: [MON],
      blocks: [block('b', 600, 660), block('a', 630, 700), block('c', 700, 720)],
      availability: NINE_TO_FIVE,
    });
    expect(conflicts).toEqual([{ kind: 'overlap', date: MON, blockIds: ['a', 'b'] }]);
  });

  it('flags buffers that run into another block or its buffer', () => {
    const { conflicts } = analyzePlanner({
      dates: [MON],
      blocks: [
        block('a', 600, 660, { bufferAfterMinutes: 10 }),
        block('b', 665, 700),
        block('c', 760, 780, { bufferBeforeMinutes: 15 }),
        block('d', 720, 750, { bufferAfterMinutes: 0 }),
        block('e', 800, 820, { bufferAfterMinutes: 10 }),
        block('f', 840, 860, { bufferBeforeMinutes: 10 }),
      ],
      availability: NINE_TO_FIVE,
    });
    expect(conflicts).toEqual([
      { kind: 'buffer_overlap', date: MON, blockIds: ['a', 'b'] },
      { kind: 'buffer_overlap', date: MON, blockIds: ['c', 'd'] },
    ]);
  });

  it('flags blocks outside the available window and on a day off', () => {
    const { conflicts } = analyzePlanner({
      dates: [MON],
      blocks: [
        block('early', 500, 560),
        block('late', 1000, 1030),
        block('inside', 540, 1020),
        block('off', 600, 630, { date: '2030-01-12' }),
      ],
      availability: NINE_TO_FIVE,
    });
    expect(conflicts.filter((c) => c.kind === 'outside_availability')).toEqual([
      { kind: 'outside_availability', date: MON, blockIds: ['early'] },
      { kind: 'outside_availability', date: MON, blockIds: ['late'] },
      { kind: 'outside_availability', date: '2030-01-12', blockIds: ['off'] },
    ]);
  });

  it('flags a day over capacity, counting buffers', () => {
    const { days, conflicts } = analyzePlanner({
      dates: [MON],
      blocks: [
        block('a', 540, 780, { bufferAfterMinutes: 0 }),
        block('b', 780, 1020, { bufferBeforeMinutes: 0, bufferAfterMinutes: 1 }),
      ],
      availability: NINE_TO_FIVE,
    });
    expect(days[0]).toMatchObject({ plannedMinutes: 481, freeMinutes: 0, overCapacity: true });
    expect(conflicts).toContainEqual({ kind: 'over_capacity', date: MON, blockIds: [] });
  });

  it('flags open task blocks after the due date only', () => {
    const { conflicts } = analyzePlanner({
      dates: [MON],
      blocks: [
        block('late', 600, 630, { task: { dueDate: '2030-01-06', open: true } }),
        block('ontime', 630, 660, { task: { dueDate: MON, open: true } }),
        block('done', 660, 690, { task: { dueDate: '2030-01-01', open: false } }),
        block('nodue', 690, 720, { task: { dueDate: null, open: true } }),
      ],
      availability: NINE_TO_FIVE,
    });
    expect(conflicts).toEqual([{ kind: 'past_due', date: MON, blockIds: ['late'] }]);
  });

  it('sorts conflicts by date, kind and blocks', () => {
    const { conflicts } = analyzePlanner({
      dates: [TUE, MON],
      blocks: [
        block('z', 600, 700, { date: TUE }),
        block('y', 650, 1030, { date: TUE }),
        block('x', 600, 700),
        block('w', 650, 700),
      ],
      availability: NINE_TO_FIVE,
    });
    expect(conflicts.map((c) => `${c.date}:${c.kind}:${c.blockIds.join('+')}`)).toEqual([
      `${MON}:overlap:w+x`,
      `${TUE}:overlap:y+z`,
      `${TUE}:outside_availability:y`,
    ]);
  });

  it('refuses malformed blocks and dates', () => {
    expect(() => assertPlannerBlock(block('a', 600, 600))).toThrow(PlannerInputError);
    expect(() => assertPlannerBlock(block('a', 600, 1441))).toThrow(PlannerInputError);
    expect(() => assertPlannerBlock(block('a', -1, 10))).toThrow(PlannerInputError);
    expect(() => assertPlannerBlock(block('a', 0, 10, { bufferAfterMinutes: 1.5 }))).toThrow(
      PlannerInputError,
    );
    expect(() => assertPlannerBlock(block('a', 0, 10, { date: '2030-02-30' }))).toThrow(
      PlannerInputError,
    );
    expect(() => analyzePlanner({ dates: ['x'], blocks: [], availability: {} })).toThrow(
      PlannerInputError,
    );
  });
});

describe('planner helpers', () => {
  it('reservedRange clamps to the day; plannedMinutes counts buffers', () => {
    const b = block('a', 5, 1430, { bufferBeforeMinutes: 30, bufferAfterMinutes: 30 });
    expect(reservedRange(b)).toEqual({ start: 0, end: 1440 });
    expect(plannedMinutesOf(b)).toBe(1485);
  });

  it('snapMinutes rounds to the step within the day', () => {
    expect(snapMinutes(607)).toBe(600);
    expect(snapMinutes(608)).toBe(615);
    expect(snapMinutes(-20)).toBe(0);
    expect(snapMinutes(1500)).toBe(1440);
    expect(snapMinutes(13, 5)).toBe(15);
  });

  it('shiftWithinDay keeps the length and never crosses midnight', () => {
    expect(shiftWithinDay({ startMinute: 600, endMinute: 660 }, 15)).toEqual({
      startMinute: 615,
      endMinute: 675,
    });
    expect(shiftWithinDay({ startMinute: 30, endMinute: 90 }, -60)).toEqual({
      startMinute: 0,
      endMinute: 60,
    });
    expect(shiftWithinDay({ startMinute: 1380, endMinute: 1440 }, 15)).toEqual({
      startMinute: 1380,
      endMinute: 1440,
    });
  });

  it('firstFreeStart finds the first gap in the window', () => {
    const window = { startMinute: 540, endMinute: 1020 };
    expect(firstFreeStart([], 30, window)).toBe(540);
    expect(firstFreeStart([block('a', 540, 600, { bufferAfterMinutes: 10 })], 30, window)).toBe(
      615,
    );
    expect(firstFreeStart([block('a', 540, 1020)], 30, window)).toBeNull();
    expect(firstFreeStart([], 30, null)).toBe(0);
  });
});
