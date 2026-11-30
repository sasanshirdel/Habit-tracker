/**
 * Property tests of the review metrics (P4-09, ADR-0047): seeded random periods, blocks and tasks
 * checked against invariants and a straightforward oracle. No fast-check: the in-repo seeded
 * generator (ADR-0029); a failure names its seed.
 */
import { describe, expect, it } from 'vitest';
import { addDays, daysBetween } from './dates.js';
import {
  REVIEW_BLOCK_KINDS,
  reviewMetrics,
  reviewPeriod,
  type ReviewBlockInput,
  type ReviewTaskInput,
  type ReviewTaskStatus,
} from './reviews.js';
import { Gen } from './test-support/random.js';

const RUNS = 300;
const BASE = '2030-03-10';
const STATUSES: readonly ReviewTaskStatus[] = ['todo', 'in_progress', 'completed', 'cancelled'];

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
  const period = reviewPeriod(
    gen.pick(['daily', 'weekly'] as const),
    gen.dateNear(BASE, 0, 20),
    gen.weekStart(),
  );
  const tasks: ReviewTaskInput[] = Array.from({ length: gen.int(0, 12) }, (_, i) => {
    const status = gen.pick(STATUSES);
    return {
      id: `t${i}`,
      status,
      completedOn: status === 'completed' || gen.bool(0.1) ? gen.dateNear(BASE, -5, 30) : null,
      dueDate: gen.bool(0.6) ? gen.dateNear(BASE, -5, 30) : null,
      estimatedMinutes: gen.bool(0.5) ? gen.int(0, 300) : null,
      actualMinutes: gen.bool(0.5) ? gen.int(0, 300) : null,
    };
  });
  const blocks: ReviewBlockInput[] = Array.from({ length: gen.int(0, 15) }, (_, i) => {
    const start = gen.int(0, 90) * 15;
    const kind = gen.pick(REVIEW_BLOCK_KINDS);
    return {
      id: `b${String(i).padStart(2, '0')}`,
      date: gen.dateNear(period.startDate, -2, 9),
      startMinute: start,
      endMinute: Math.min(1440, start + gen.int(1, 16) * 15),
      bufferBeforeMinutes: gen.pick([0, 0, 5, 15]),
      bufferAfterMinutes: gen.pick([0, 0, 5, 15]),
      kind,
      taskId: kind === 'task' && tasks.length > 0 && gen.bool(0.85) ? gen.pick(tasks).id : null,
    };
  });
  const availability = Object.fromEntries(
    [1, 2, 3, 4, 5, 6, 7].map((w) => [
      w,
      gen.bool(0.2) ? null : { startMinute: 480, endMinute: 480 + gen.int(1, 40) * 15 },
    ]),
  );
  return { period, today: gen.dateNear(BASE, -3, 40), blocks, tasks, availability };
}

describe('reviewMetrics properties', () => {
  it('is deterministic and independent of input order', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const a = reviewMetrics(input);
      const b = reviewMetrics({
        ...input,
        blocks: [...input.blocks].reverse(),
        tasks: [...input.tasks].reverse(),
      });
      expect(b).toEqual(a);
    });
  });

  it('keeps its totals consistent', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const m = reviewMetrics(input);
      const kinds = Object.values(m.planned.byKind).reduce((s, v) => s + v, 0);
      expect(kinds).toBe(m.planned.totalMinutes);
      expect(m.days.reduce((s, d) => s + d.plannedMinutes, 0)).toBe(m.planned.totalMinutes);
      expect(m.days.reduce((s, d) => s + d.blockCount, 0)).toBe(m.planned.blockCount);
      expect(m.days.reduce((s, d) => s + d.completedTasks, 0)).toBe(m.completed.total);
      expect(m.plannedTasks.done + m.plannedTasks.notDone).toBe(m.plannedTasks.planned);
      expect(m.plannedTasks.doneMinutes + m.plannedTasks.notDoneMinutes).toBe(
        m.planned.byKind.task -
          input.blocks
            .filter(
              (b) =>
                b.kind === 'task' &&
                b.taskId === null &&
                b.date >= m.period.startDate &&
                b.date <= m.period.endDate,
            )
            .reduce((s, b) => s + b.endMinute - b.startMinute, 0),
      );
      expect(m.completed.planned + m.completed.unplanned).toBe(m.completed.total);
      expect(m.completed.planned).toBeLessThanOrEqual(m.plannedTasks.done);
      const rate = m.plannedTasks.completionRate;
      if (m.plannedTasks.planned === 0) expect(rate).toBeNull();
      else {
        expect(rate).toBeGreaterThanOrEqual(0);
        expect(rate).toBeLessThanOrEqual(100);
        expect(Number.isInteger(rate)).toBe(true);
      }
      expect(m.estimates.differenceMinutes).toBe(
        m.estimates.actualMinutes - m.estimates.estimatedMinutes,
      );
      expect(Object.values(m.conflicts.byKind).reduce((s, v) => s + v, 0)).toBe(m.conflicts.total);
      expect(m.referenceDate <= input.today).toBe(true);
      expect(daysBetween(m.period.endDate, m.referenceDate)).toBeLessThanOrEqual(1);
    });
  });

  it('matches a straightforward oracle for completions and overdue tasks', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const m = reviewMetrics(input);
      const { startDate, endDate } = input.period;
      const completedIn = input.tasks.filter(
        (t) =>
          t.status === 'completed' &&
          t.completedOn !== null &&
          t.completedOn >= startDate &&
          t.completedOn <= endDate,
      );
      expect(m.completed.total).toBe(completedIn.length);
      const ref = [addDays(endDate, 1), input.today].sort()[0]!;
      const overdue = input.tasks.filter(
        (t) =>
          (t.status === 'todo' || t.status === 'in_progress') &&
          t.dueDate !== null &&
          t.dueDate < ref,
      );
      expect(m.overdueOpen).toBe(overdue.length);
      const plannedIds = new Set(
        input.blocks
          .filter((b) => b.taskId !== null && b.date >= startDate && b.date <= endDate)
          .map((b) => b.taskId),
      );
      expect(m.plannedTasks.planned).toBe(plannedIds.size);
      const done = [...plannedIds].filter((id) => {
        const t = input.tasks.find((x) => x.id === id);
        return t?.status === 'completed' && t.completedOn !== null && t.completedOn <= endDate;
      });
      expect(m.plannedTasks.done).toBe(done.length);
    });
  });
});
