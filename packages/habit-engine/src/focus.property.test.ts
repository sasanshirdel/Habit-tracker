/**
 * Property tests of the focus timer (P5-01, ADR-0049): seeded random event sequences against an
 * injected clock. Whatever the order, gaps and sleeps, the recorded time never exceeds the planned
 * length, never goes negative, and wall time = counted + paused (+ overrun only before a natural
 * end). The in-repo seeded generator (ADR-0029); a failure names its seed.
 */
import { describe, expect, it } from 'vitest';
import {
  applyFocusEvent,
  FOCUS_LIMITS,
  focusTimerView,
  FocusTransitionError,
  settleFocusTimer,
  type FocusEnding,
  type FocusEvent,
  type FocusTimer,
} from './focus.js';
import { Gen } from './test-support/random.js';

const RUNS = 400;
const T0 = Date.UTC(2030, 2, 10, 8, 0, 0);

function forEachSeed(fn: (gen: Gen) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    try {
      fn(new Gen(seed));
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function randomEvent(gen: Gen): FocusEvent {
  const type = gen.pick(['pause', 'resume', 'extend', 'complete', 'abandon', 'pause', 'resume']);
  return type === 'extend' ? { type, minutes: gen.int(1, 60) } : ({ type } as FocusEvent);
}

/** Drives one random session; settles before each event like the API does. */
function simulate(gen: Gen) {
  let now = T0;
  let timer: FocusTimer = {
    kind: gen.pick(['focus', 'short_break', 'long_break'] as const),
    startedAt: T0,
    plannedMinutes: gen.int(1, 120),
    pausedAt: null,
    pausedMs: 0,
    interruptions: 0,
  };
  let end: FocusEnding | null = null;
  for (let step = 0; step < 30 && !end; step += 1) {
    // Gaps from a second to many hours (a tab asleep overnight).
    now += gen.bool(0.15) ? gen.int(1, 30) * 3_600_000 : gen.int(1_000, 20 * 60_000);
    const settled = settleFocusTimer(timer, now);
    if (settled) {
      end = settled;
      break;
    }
    try {
      const next = applyFocusEvent(timer, randomEvent(gen), now);
      if (next.kind === 'ended') end = next.ending;
      else timer = next.timer;
    } catch (error) {
      if (!(error instanceof FocusTransitionError)) throw error;
    }
  }
  return { timer, end, now };
}

describe('focus timer properties', () => {
  it('records 0 ≤ actual ≤ planned and ends between start and the last event', () => {
    forEachSeed((gen) => {
      const { timer, end, now } = simulate(gen);
      if (!end) return;
      expect(end.actualSeconds).toBeGreaterThanOrEqual(0);
      expect(end.actualSeconds).toBeLessThanOrEqual(timer.plannedMinutes * 60);
      expect(end.pausedSeconds).toBeGreaterThanOrEqual(0);
      expect(end.endedAt).toBeGreaterThanOrEqual(timer.startedAt);
      expect(end.endedAt).toBeLessThanOrEqual(now);
      // Wall time between start and end is counted time + paused time (to the second).
      const wall = (end.endedAt - timer.startedAt) / 1000;
      expect(Math.abs(wall - end.actualSeconds - end.pausedSeconds)).toBeLessThanOrEqual(2);
    });
  });

  it('a timer settled after a long sleep is credited exactly its plan, at its natural end', () => {
    forEachSeed((gen) => {
      const { timer, end } = simulate(gen);
      if (end || timer.pausedAt !== null) return;
      const late = focusTimerView(timer, T0).endsAt! + gen.int(0, 48) * 3_600_000;
      const settled = settleFocusTimer(timer, late)!;
      expect(settled.status).toBe('completed');
      expect(settled.actualSeconds).toBe(timer.plannedMinutes * 60);
      expect(settled.endedAt).toBe(
        timer.startedAt + timer.pausedMs + timer.plannedMinutes * 60_000,
      );
    });
  });

  it('the view is monotonic while running and frozen while paused', () => {
    forEachSeed((gen) => {
      const { timer, end, now } = simulate(gen);
      if (end) return;
      const a = focusTimerView(timer, now);
      const b = focusTimerView(timer, now + gen.int(1, 600_000));
      if (timer.pausedAt === null) expect(b.elapsedMs).toBeGreaterThanOrEqual(a.elapsedMs);
      else expect(b.elapsedMs).toBe(a.elapsedMs);
      expect(a.elapsedMs + a.remainingMs).toBeGreaterThanOrEqual(a.plannedMs);
      expect(timer.plannedMinutes).toBeLessThanOrEqual(FOCUS_LIMITS.maxPlannedMinutes);
    });
  });
});
