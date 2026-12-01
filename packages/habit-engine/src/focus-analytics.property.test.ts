/**
 * Property tests of the focus analytics (P5-02, ADR-0050): seeded random segments (in-repo
 * generator, ADR-0029; a failure names its seed).
 */
import { describe, expect, it } from 'vitest';
import { addDays } from './dates.js';
import { focusAnalytics, type FocusAnalyticsSegment } from './focus-analytics.js';
import { FOCUS_KINDS } from './focus.js';
import { zonedInstant } from './reminders.js';
import { Gen } from './test-support/random.js';

const RUNS = 200;
const ZONES = ['Asia/Tehran', 'UTC', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe'];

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
  const timeZone = gen.pick(ZONES);
  const from = addDays('2030-03-01', gen.int(0, 250));
  const to = addDays(from, gen.int(0, 40));
  const base = Date.parse(zonedInstant(addDays(from, -45), '00:00', timeZone));
  const segments: FocusAnalyticsSegment[] = Array.from({ length: gen.int(0, 60) }, (_, i) => {
    const startedAt = base + gen.int(0, 130 * 24 * 60) * 60_000 + gen.int(0, 59_999);
    const plannedMinutes = gen.int(5, 120);
    const status = gen.pick(['completed', 'completed', 'abandoned', 'active'] as const);
    const actualSeconds = gen.int(0, plannedMinutes * 60);
    const wall = actualSeconds * 1000 + gen.int(0, 3) * gen.int(0, 3 * 3_600_000);
    return {
      id: `s${String(i).padStart(3, '0')}`,
      kind: gen.bool(0.7) ? 'focus' : gen.pick(FOCUS_KINDS),
      status,
      startedAt,
      endedAt: status === 'active' ? null : startedAt + wall,
      plannedMinutes,
      actualSeconds: status === 'active' ? null : actualSeconds,
      taskId: gen.bool(0.5) ? `t${gen.int(1, 8)}` : null,
      goalId: gen.bool(0.4) ? `g${gen.int(1, 8)}` : null,
    };
  });
  return {
    segments,
    from,
    to,
    timeZone,
    weekStart: gen.pick(['saturday', 'sunday', 'monday'] as const),
    dailyTargetMinutes: gen.pick([0, 25, 60, 120]),
    today: gen.bool() ? to : null,
  };
}

function shuffled<T>(gen: Gen, values: readonly T[]): T[] {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = gen.int(0, i);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

describe('focusAnalytics properties', () => {
  it('days, hours and weeks each add up to the total', () => {
    forEachSeed((gen) => {
      const r = focusAnalytics(randomCase(gen));
      expect(sum(r.days.map((d) => d.focusSeconds))).toBe(r.focusSeconds);
      expect(sum(r.hours)).toBe(r.focusSeconds);
      expect(sum(r.weeks.map((w) => w.focusSeconds))).toBe(r.focusSeconds);
      expect(sum(r.weeks.map((w) => w.completedBlocks))).toBe(r.completedBlocks);
      expect(r.days).toHaveLength(r.dayCount);
      expect(r.weeks[0]?.start).toBe(r.from);
      expect(r.weeks.at(-1)?.end).toBe(r.to);
      for (const w of r.weeks) expect(w.end >= w.start).toBe(true);
    });
  });

  it('does not depend on the order of the segments', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const a = focusAnalytics(input);
      const b = focusAnalytics({ ...input, segments: shuffled(gen, input.segments) });
      expect(b).toEqual(a);
    });
  });

  it('never counts more than the completed focus seconds, nor breaks or abandoned time', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const r = focusAnalytics(input);
      const countable = sum(
        input.segments
          .filter((s) => s.kind === 'focus' && s.status === 'completed')
          .map((s) => s.actualSeconds ?? 0),
      );
      expect(r.focusSeconds + r.previous.focusSeconds).toBeLessThanOrEqual(countable);
      const onlyBreaks = focusAnalytics({
        ...input,
        segments: input.segments.filter((s) => s.kind !== 'focus' || s.status !== 'completed'),
      });
      expect(onlyBreaks.focusSeconds).toBe(0);
    });
  });

  it('keeps the derived numbers consistent', () => {
    forEachSeed((gen) => {
      const r = focusAnalytics(randomCase(gen));
      expect(r.startedBlocks).toBe(r.completedBlocks + r.abandonedBlocks);
      if (r.completionPercent !== null) {
        expect(r.completionPercent).toBeGreaterThanOrEqual(0);
        expect(r.completionPercent).toBeLessThanOrEqual(100);
      }
      expect(r.completedSeconds).toBeLessThanOrEqual(r.plannedSeconds);
      expect(r.target.currentStreak).toBeLessThanOrEqual(r.dayCount);
      expect(r.target.longestStreak).toBeLessThanOrEqual(r.target.daysMet);
      expect(r.target.daysMet).toBe(r.days.filter((d) => d.metTarget).length);
      expect(sum(r.topTasks.map((t) => t.focusSeconds))).toBeLessThanOrEqual(r.focusSeconds);
      expect(r.topTasks.length).toBeLessThanOrEqual(5);
      if (r.bestDay) {
        expect(Math.max(...r.days.map((d) => d.focusSeconds))).toBe(r.bestDay.focusSeconds);
      }
    });
  });

  it('splits a range into two halves without losing time', () => {
    forEachSeed((gen) => {
      const input = randomCase(gen);
      const whole = focusAnalytics(input);
      if (whole.dayCount < 2) return;
      const mid = addDays(input.from, gen.int(0, whole.dayCount - 2));
      const a = focusAnalytics({ ...input, to: mid });
      const b = focusAnalytics({ ...input, from: addDays(mid, 1) });
      expect(a.focusSeconds + b.focusSeconds).toBe(whole.focusSeconds);
      expect(a.completedBlocks + b.completedBlocks).toBe(whole.completedBlocks);
    });
  });
});
