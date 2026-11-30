/**
 * Property tests of the schedule suggestions (P4-10, ADR-0048): seeded random days of existing
 * blocks, availability, tasks and clocks. Whatever the input, adding the proposal to the existing
 * blocks must not add an overlap, buffer-overlap, outside-hours or over-capacity conflict per
 * {@link analyzePlanner}, must not start before now on today, must stay on the 15-minute grid, and
 * must be deterministic (and independent of input order). No fast-check (ADR-0029).
 */
import { describe, expect, it } from 'vitest';
import { TASK_PRIORITIES } from '@habit/shared-types';
import { addDays } from './dates.js';
import {
  analyzePlanner,
  reservedRange,
  type PlannerAvailability,
  type PlannerBlockInput,
  type PlannerConflict,
} from './planner.js';
import {
  checkSuggestionApply,
  suggestDaySchedule,
  type SuggestionExistingBlock,
  type SuggestionInput,
  type SuggestionTaskInput,
} from './suggestions.js';
import { Gen } from './test-support/random.js';

const RUNS = 400;
const DATE = '2030-01-07';
const CHECKED = new Set(['overlap', 'buffer_overlap', 'outside_availability', 'over_capacity']);

function forEachSeed(fn: (gen: Gen) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    try {
      fn(new Gen(seed));
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function randomInput(gen: Gen): SuggestionInput {
  const availability: Record<number, { startMinute: number; endMinute: number } | null> = {};
  if (gen.bool(0.1)) {
    availability[1] = null;
  } else {
    const start = gen.int(0, 80) * 5;
    availability[1] = {
      startMinute: start,
      endMinute: Math.min(1440, start + gen.int(1, 200) * 5),
    };
  }
  const blocks: SuggestionExistingBlock[] = Array.from({ length: gen.int(0, 8) }, (_, i) => {
    const start = gen.int(0, 280) * 5;
    return {
      id: `b${i}`,
      taskId: gen.bool(0.3) ? `t${gen.int(0, 15)}` : null,
      startMinute: start,
      endMinute: Math.min(1440, start + gen.int(1, 24) * 5),
      bufferBeforeMinutes: gen.bool(0.5) ? 0 : gen.int(1, 6) * 5,
      bufferAfterMinutes: gen.bool(0.5) ? 0 : gen.int(1, 6) * 5,
    };
  });
  const tasks: SuggestionTaskInput[] = Array.from({ length: gen.int(0, 16) }, (_, i) => ({
    id: `t${i}`,
    title: `T${i}`,
    status: gen.pick(['todo', 'todo', 'in_progress', 'completed', 'cancelled'] as const),
    priority: gen.pick(TASK_PRIORITIES),
    dueDate: gen.bool(0.4) ? null : addDays(DATE, gen.int(-4, 6)),
    urgent: gen.bool(0.3) ? null : gen.bool(),
    important: gen.bool(0.3) ? null : gen.bool(),
    estimatedMinutes: gen.bool(0.3) ? null : gen.int(1, 300),
  }));
  return {
    date: DATE,
    today: addDays(DATE, gen.int(-2, 1)),
    nowMinute: gen.int(0, 1440),
    availability: availability as PlannerAvailability,
    blocks,
    tasks,
    historyFactor: gen.bool(0.5) ? null : gen.int(20, 300) / 100,
    bufferBeforeMinutes: gen.bool(0.6) ? 0 : gen.int(1, 4) * 5,
    bufferAfterMinutes: gen.bool(0.4) ? 5 : gen.int(0, 4) * 5,
  };
}

const key = (c: PlannerConflict) => `${c.kind}:${c.blockIds.join(',')}`;

describe('suggestDaySchedule properties', () => {
  it('never adds an overlap, buffer, outside-hours or over-capacity conflict', () => {
    let total = 0;
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const result = suggestDaySchedule(input);
      total += result.blocks.length;
      const existing: PlannerBlockInput[] = input.blocks.map((b) => ({ ...b, date: DATE }));
      const proposed: PlannerBlockInput[] = result.blocks.map((b, i) => ({
        id: `s${i}`,
        date: DATE,
        startMinute: b.startMinute,
        endMinute: b.endMinute,
        bufferBeforeMinutes: b.bufferBeforeMinutes,
        bufferAfterMinutes: b.bufferAfterMinutes,
      }));
      const run = (blocks: PlannerBlockInput[]) =>
        analyzePlanner({ dates: [DATE], blocks, availability: input.availability })
          .conflicts.filter((c) => CHECKED.has(c.kind))
          .map(key);
      const before = new Set(run(existing));
      const added = run([...existing, ...proposed]).filter((k) => !before.has(k));
      expect(added).toEqual([]);
      expect(input.blocks.length + proposed.length).toBeLessThanOrEqual(50);
      // The server-side re-check agrees with the engine.
      expect(
        checkSuggestionApply({
          date: DATE,
          today: input.today,
          nowMinute: input.nowMinute,
          availability: input.availability,
          blocks: input.blocks,
          proposals: result.blocks,
        }),
      ).toEqual([]);
    });
    // The generator is not degenerate: plenty of proposals were actually checked.
    expect(total).toBeGreaterThan(RUNS / 2);
  });

  it('stays on the grid, after now, and skips closed or already planned tasks', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const result = suggestDaySchedule(input);
      const planned = new Set(input.blocks.map((b) => b.taskId));
      const seen = new Set<string>();
      for (const b of result.blocks) {
        expect(b.startMinute % 15).toBe(0);
        expect(b.endMinute % 15).toBe(0);
        expect(b.endMinute - b.startMinute).toBeGreaterThanOrEqual(15);
        expect(input.date >= input.today).toBe(true);
        if (input.date === input.today) {
          expect(reservedRange(b).start).toBeGreaterThanOrEqual(input.nowMinute);
        }
        const task = input.tasks.find((t) => t.id === b.taskId)!;
        expect(['todo', 'in_progress']).toContain(task.status);
        expect(planned.has(b.taskId)).toBe(false);
        expect(seen.has(b.taskId)).toBe(false);
        seen.add(b.taskId);
      }
      const open = input.tasks.filter(
        (t) => (t.status === 'todo' || t.status === 'in_progress') && !planned.has(t.id),
      );
      expect(result.blocks.length + result.unfit.length).toBe(open.length);
      expect(result.totals.consideredTasks).toBe(open.length);
    });
  });

  it('is deterministic and independent of input order', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const first = suggestDaySchedule(input);
      expect(suggestDaySchedule(input)).toEqual(first);
      const shuffled = {
        ...input,
        tasks: [...input.tasks].reverse(),
        blocks: [...input.blocks].reverse(),
      };
      expect(suggestDaySchedule(shuffled)).toEqual(first);
    });
  });
});
