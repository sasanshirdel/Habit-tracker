/**
 * Property tests of the planner conflict engine (P4-07, ADR-0045): seeded random days of blocks,
 * buffers, availability and due dates, checked against a minute-by-minute oracle. No fast-check:
 * the in-repo seeded generator (ADR-0029); a failure names its seed.
 */
import { describe, expect, it } from 'vitest';
import { addDays, isoWeekday } from './dates.js';
import {
  analyzePlanner,
  firstFreeStart,
  reservedRange,
  shiftWithinDay,
  type PlannerAvailability,
  type PlannerBlockInput,
} from './planner.js';
import { Gen } from './test-support/random.js';

const RUNS = 300;
const BASE = '2030-01-07';

function forEachSeed(fn: (gen: Gen) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    try {
      fn(new Gen(seed));
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function randomCase(gen: Gen) {
  const dates = Array.from({ length: gen.int(1, 7) }, (_, i) => addDays(BASE, i));
  const availability: Record<number, { startMinute: number; endMinute: number } | null> = {};
  for (let weekday = 1; weekday <= 7; weekday += 1) {
    if (gen.bool(0.2)) {
      availability[weekday] = null;
    } else {
      const start = gen.int(0, 80) * 15;
      availability[weekday] = {
        startMinute: start,
        endMinute: start + gen.int(1, 96 - start / 15) * 15,
      };
    }
  }
  const blocks: PlannerBlockInput[] = Array.from({ length: gen.int(0, 10) }, (_, i) => {
    const start = gen.int(0, 94) * 15;
    const end = Math.min(1440, start + gen.int(1, 16) * 15);
    return {
      id: `b${String(i).padStart(2, '0')}`,
      date: gen.pick(dates),
      startMinute: start,
      endMinute: end,
      bufferBeforeMinutes: gen.bool(0.5) ? 0 : gen.int(1, 6) * 5,
      bufferAfterMinutes: gen.bool(0.5) ? 0 : gen.int(1, 6) * 5,
      task: gen.bool(0.5)
        ? { dueDate: gen.bool(0.2) ? null : addDays(BASE, gen.int(-3, 8)), open: gen.bool(0.7) }
        : null,
    };
  });
  return { dates, availability: availability as PlannerAvailability, blocks };
}

const occupied = (b: PlannerBlockInput, m: number) => m >= b.startMinute && m < b.endMinute;
const reserved = (b: PlannerBlockInput, m: number) => {
  const r = reservedRange(b);
  return m >= r.start && m < r.end;
};

describe('analyzePlanner (properties)', () => {
  it('matches a minute-by-minute oracle', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const result = analyzePlanner(input);
      const expected = new Set<string>();
      for (const [i, a] of input.blocks.entries()) {
        for (const b of input.blocks.slice(i + 1)) {
          if (a.date !== b.date) continue;
          let core = false;
          let pad = false;
          for (let m = 0; m < 1440; m += 1) {
            if (occupied(a, m) && occupied(b, m)) core = true;
            if (reserved(a, m) && reserved(b, m)) pad = true;
          }
          const ids = [a.id, b.id].sort().join('+');
          if (core) expected.add(`${a.date}:overlap:${ids}`);
          else if (pad) expected.add(`${a.date}:buffer_overlap:${ids}`);
        }
        const window = input.availability[isoWeekday(a.date)];
        let outside = !window;
        for (let m = a.startMinute; m < a.endMinute && !outside; m += 1) {
          if (window && (m < window.startMinute || m >= window.endMinute)) outside = true;
        }
        if (outside) expected.add(`${a.date}:outside_availability:${a.id}`);
        if (a.task?.open && a.task.dueDate && a.date > a.task.dueDate) {
          expected.add(`${a.date}:past_due:${a.id}`);
        }
      }
      for (const date of input.dates) {
        const window = input.availability[isoWeekday(date)];
        const available = window ? window.endMinute - window.startMinute : 0;
        const planned = input.blocks
          .filter((b) => b.date === date)
          .reduce(
            (s, b) =>
              s + b.endMinute - b.startMinute + b.bufferBeforeMinutes + b.bufferAfterMinutes,
            0,
          );
        if (planned > available) expected.add(`${date}:over_capacity:`);
        const day = result.days.find((d) => d.date === date)!;
        expect(day.availableMinutes).toBe(available);
        expect(day.plannedMinutes).toBe(planned);
        expect(day.freeMinutes).toBe(Math.max(0, available - planned));
      }
      const actual = result.conflicts.map((c) => `${c.date}:${c.kind}:${c.blockIds.join('+')}`);
      expect(new Set(actual)).toEqual(expected);
      expect(actual.length).toBe(expected.size);
    });
  });

  it('is independent of the order of the blocks', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const reversed = { ...input, blocks: [...input.blocks].reverse() };
      expect(analyzePlanner(reversed)).toEqual(analyzePlanner(input));
    });
  });

  it('a block placed at firstFreeStart conflicts with nothing on its day but capacity', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const date = input.dates[0]!;
      const window = input.availability[isoWeekday(date)] ?? null;
      const length = gen.int(1, 8) * 15;
      const sameDay = input.blocks.filter((b) => b.date === date);
      const start = firstFreeStart(sameDay, length, window);
      if (start === null) return;
      const probe: PlannerBlockInput = {
        id: 'zz-probe',
        date,
        startMinute: start,
        endMinute: start + length,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
      };
      const { conflicts } = analyzePlanner({ ...input, blocks: [...input.blocks, probe] });
      const mine = conflicts.filter((c) => c.blockIds.includes('zz-probe'));
      expect(mine.filter((c) => c.kind !== 'outside_availability' || window !== null)).toEqual([]);
    });
  });

  it('shiftWithinDay keeps length and stays in the day', () => {
    forEachSeed((gen) => {
      const start = gen.int(0, 95) * 15;
      const end = Math.min(1440, start + gen.int(1, 20) * 15);
      const moved = shiftWithinDay({ startMinute: start, endMinute: end }, gen.int(-200, 200) * 15);
      expect(moved.endMinute - moved.startMinute).toBe(end - start);
      expect(moved.startMinute).toBeGreaterThanOrEqual(0);
      expect(moved.endMinute).toBeLessThanOrEqual(1440);
    });
  });
});
