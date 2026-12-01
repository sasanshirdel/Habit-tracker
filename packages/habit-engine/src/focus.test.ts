import { describe, expect, it } from 'vitest';
import {
  applyFocusEvent,
  assertFocusSettings,
  clockOffsetMs,
  FOCUS_DEFAULT_SETTINGS,
  FOCUS_LIMITS,
  FocusInputError,
  focusTargetPercent,
  focusTimerView,
  FocusTransitionError,
  nextBreakKind,
  plannedMinutesFor,
  settleFocusTimer,
  type FocusTimer,
} from './focus.js';

const T0 = Date.UTC(2030, 2, 10, 8, 0, 0);
const MIN = 60_000;

const timer = (overrides: Partial<FocusTimer> = {}): FocusTimer => ({
  kind: 'focus',
  startedAt: T0,
  plannedMinutes: 25,
  pausedAt: null,
  pausedMs: 0,
  interruptions: 0,
  ...overrides,
});

/** Runs events against an injected clock and returns the final timer or ending. */
function run(start: FocusTimer, steps: [number, Parameters<typeof applyFocusEvent>[1]][]) {
  let current: FocusTimer = start;
  for (const [at, event] of steps) {
    const next = applyFocusEvent(current, event, at);
    if (next.kind === 'ended') return next.ending;
    current = next.timer;
  }
  return current;
}

describe('focusTimerView', () => {
  it('counts wall time from startedAt while running', () => {
    const view = focusTimerView(timer(), T0 + 10 * MIN);
    expect(view).toEqual({
      phase: 'running',
      elapsedMs: 10 * MIN,
      remainingMs: 15 * MIN,
      plannedMs: 25 * MIN,
      overrunMs: 0,
      endsAt: T0 + 25 * MIN,
    });
  });

  it('freezes while paused and has no end instant', () => {
    const paused = timer({ pausedAt: T0 + 5 * MIN });
    expect(focusTimerView(paused, T0 + 50 * MIN)).toMatchObject({
      phase: 'paused',
      elapsedMs: 5 * MIN,
      remainingMs: 20 * MIN,
      endsAt: null,
    });
  });

  it('subtracts ended pauses and moves the end instant', () => {
    const view = focusTimerView(timer({ pausedMs: 3 * MIN }), T0 + 10 * MIN);
    expect(view.elapsedMs).toBe(7 * MIN);
    expect(view.endsAt).toBe(T0 + 28 * MIN);
  });

  it('reports the overrun of a timer read after its end (a sleeping tab)', () => {
    const view = focusTimerView(timer(), T0 + 90 * MIN);
    expect(view).toMatchObject({ phase: 'ended', remainingMs: 0, overrunMs: 65 * MIN });
  });

  it('ends exactly at the planned length', () => {
    expect(focusTimerView(timer(), T0 + 25 * MIN - 1).phase).toBe('running');
    expect(focusTimerView(timer(), T0 + 25 * MIN).phase).toBe('ended');
  });

  it('reads a clock behind startedAt (skew) as 0 elapsed', () => {
    expect(focusTimerView(timer(), T0 - 5_000)).toMatchObject({
      phase: 'running',
      elapsedMs: 0,
      remainingMs: 25 * MIN,
    });
    expect(focusTimerView(timer({ pausedAt: T0 - 1_000 }), T0).elapsedMs).toBe(0);
  });

  it('rejects a malformed timer', () => {
    expect(() => focusTimerView(timer({ plannedMinutes: 0 }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ plannedMinutes: 241 }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ pausedMs: -1 }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ startedAt: Number.NaN }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ pausedAt: Number.NaN }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ interruptions: -1 }), T0)).toThrow(FocusInputError);
    expect(() => focusTimerView(timer({ kind: 'nap' as never }), T0)).toThrow(FocusInputError);
  });
});

describe('applyFocusEvent (state machine)', () => {
  it('pause → resume adds the pause to pausedMs and counts an interruption', () => {
    const result = run(timer(), [
      [T0 + 5 * MIN, { type: 'pause' }],
      [T0 + 8 * MIN, { type: 'resume' }],
    ]);
    expect(result).toEqual(timer({ pausedMs: 3 * MIN, interruptions: 1 }));
  });

  it('refuses pausing twice and resuming a running timer', () => {
    const paused = run(timer(), [[T0 + MIN, { type: 'pause' }]]) as FocusTimer;
    expect(() => applyFocusEvent(paused, { type: 'pause' }, T0 + 2 * MIN)).toThrow(
      expect.objectContaining({ code: 'already_paused' }),
    );
    expect(() => applyFocusEvent(timer(), { type: 'resume' }, T0 + MIN)).toThrow(
      expect.objectContaining({ code: 'not_paused' }),
    );
  });

  it('completes early with the elapsed time and the wall-clock end', () => {
    expect(run(timer(), [[T0 + 12 * MIN + 999, { type: 'complete' }]])).toEqual({
      status: 'completed',
      endedAt: T0 + 12 * MIN + 999,
      actualSeconds: 12 * 60,
      pausedMs: 0,
      pausedSeconds: 0,
      interruptions: 0,
    });
  });

  it('completing while paused counts the open pause as paused time', () => {
    expect(
      run(timer(), [
        [T0 + 10 * MIN, { type: 'pause' }],
        [T0 + 30 * MIN, { type: 'complete' }],
      ]),
    ).toEqual({
      status: 'completed',
      endedAt: T0 + 30 * MIN,
      actualSeconds: 10 * 60,
      pausedMs: 1_200_000,
      pausedSeconds: 20 * 60,
      interruptions: 1,
    });
  });

  it('abandons with the time counted so far', () => {
    expect(run(timer(), [[T0 + 4 * MIN, { type: 'abandon' }]])).toMatchObject({
      status: 'abandoned',
      actualSeconds: 240,
    });
  });

  it('a timer that ran out completes at its natural end, credited the planned length only', () => {
    const ending = run(timer({ pausedMs: 2 * MIN }), [[T0 + 5 * 60 * MIN, { type: 'complete' }]]);
    expect(ending).toEqual({
      status: 'completed',
      endedAt: T0 + 27 * MIN,
      actualSeconds: 25 * 60,
      pausedMs: 120_000,
      pausedSeconds: 120,
      interruptions: 0,
    });
  });

  it('refuses anything but complete once the timer ran out', () => {
    for (const event of [
      { type: 'pause' },
      { type: 'resume' },
      { type: 'abandon' },
      { type: 'extend', minutes: 5 },
    ] as const) {
      expect(() => applyFocusEvent(timer(), event, T0 + 26 * MIN)).toThrow(
        expect.objectContaining({ code: 'phase_over' }),
      );
    }
  });

  it('extends the planned length within bounds (running or paused)', () => {
    expect(run(timer(), [[T0 + MIN, { type: 'extend', minutes: 10 }]])).toEqual(
      timer({ plannedMinutes: 35 }),
    );
    const paused = timer({ pausedAt: T0 + MIN });
    expect(run(paused, [[T0 + 2 * MIN, { type: 'extend', minutes: 60 }]])).toMatchObject({
      plannedMinutes: 85,
    });
    expect(() =>
      applyFocusEvent(timer({ plannedMinutes: 200 }), { type: 'extend', minutes: 41 }, T0),
    ).toThrow(expect.objectContaining({ code: 'extend_limit' }));
    for (const minutes of [0, 61, 1.5]) {
      expect(() => applyFocusEvent(timer(), { type: 'extend', minutes }, T0)).toThrow(
        expect.objectContaining({ code: 'invalid_input' }),
      );
    }
  });

  it('an extension lets the credited time pass the original plan', () => {
    const ending = run(timer(), [
      [T0 + 20 * MIN, { type: 'extend', minutes: 10 }],
      [T0 + 90 * MIN, { type: 'complete' }],
    ]);
    expect(ending).toMatchObject({ endedAt: T0 + 35 * MIN, actualSeconds: 35 * 60 });
  });

  it('refuses an unknown event', () => {
    expect(() => applyFocusEvent(timer(), { type: 'skip' } as never, T0)).toThrow(
      FocusTransitionError,
    );
  });

  it('treats an event stamped before startedAt (skew) as happening at startedAt', () => {
    expect(run(timer(), [[T0 - 10_000, { type: 'complete' }]])).toMatchObject({
      endedAt: T0,
      actualSeconds: 0,
    });
  });
});

describe('settleFocusTimer', () => {
  it('leaves a live timer alone', () => {
    expect(settleFocusTimer(timer(), T0 + 24 * MIN)).toBeNull();
    expect(settleFocusTimer(timer({ pausedAt: T0 + MIN }), T0 + 11 * 60 * MIN)).toBeNull();
  });

  it('completes a timer that ran out while nobody watched, at its natural end', () => {
    expect(
      settleFocusTimer(timer({ pausedMs: MIN, interruptions: 1 }), T0 + 48 * 3_600_000),
    ).toEqual({
      status: 'completed',
      endedAt: T0 + 26 * MIN,
      actualSeconds: 25 * 60,
      pausedMs: 60_000,
      pausedSeconds: 60,
      interruptions: 1,
    });
  });

  it('abandons a timer paused for 12 hours, at its pause', () => {
    const paused = timer({ pausedAt: T0 + 7 * MIN, interruptions: 1 });
    expect(settleFocusTimer(paused, T0 + 7 * MIN + FOCUS_LIMITS.staleAfterMs)).toEqual({
      status: 'abandoned',
      endedAt: T0 + 7 * MIN,
      actualSeconds: 7 * 60,
      pausedMs: 0,
      pausedSeconds: 0,
      interruptions: 1,
    });
    expect(settleFocusTimer(paused, T0 + 8 * MIN, 60_000)).toMatchObject({ status: 'abandoned' });
  });
});

describe('cycle and settings', () => {
  it('takes a long break after every longBreakEvery-th focus segment', () => {
    expect([1, 2, 3, 4, 5, 8].map((n) => nextBreakKind(n, 4))).toEqual([
      'short_break',
      'short_break',
      'short_break',
      'long_break',
      'short_break',
      'long_break',
    ]);
    expect(nextBreakKind(2, 2)).toBe('long_break');
    expect(() => nextBreakKind(0, 4)).toThrow(FocusInputError);
    expect(() => nextBreakKind(1, 1)).toThrow(FocusInputError);
  });

  it('plans each kind from the settings', () => {
    const settings = { ...FOCUS_DEFAULT_SETTINGS };
    expect(FOCUS_DEFAULT_SETTINGS).toEqual({
      focusMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      longBreakEvery: 4,
      dailyTargetMinutes: 120,
    });
    expect(plannedMinutesFor('focus', settings)).toBe(25);
    expect(plannedMinutesFor('short_break', settings)).toBe(5);
    expect(plannedMinutesFor('long_break', settings)).toBe(15);
    expect(() => plannedMinutesFor('nap' as never, settings)).toThrow(FocusInputError);
  });

  it('validates the settings bounds', () => {
    expect(() => assertFocusSettings(FOCUS_DEFAULT_SETTINGS)).not.toThrow();
    expect(() => assertFocusSettings({ ...FOCUS_DEFAULT_SETTINGS, focusMinutes: 4 })).toThrow(
      /focusMinutes/,
    );
    expect(() => assertFocusSettings({ ...FOCUS_DEFAULT_SETTINGS, longBreakMinutes: 61 })).toThrow(
      /longBreakMinutes/,
    );
    expect(() =>
      assertFocusSettings({ ...FOCUS_DEFAULT_SETTINGS, dailyTargetMinutes: 0.5 }),
    ).toThrow(/dailyTargetMinutes/);
    expect(() =>
      assertFocusSettings({ ...FOCUS_DEFAULT_SETTINGS, dailyTargetMinutes: 0 }),
    ).not.toThrow();
  });

  it('computes target progress', () => {
    expect(focusTargetPercent(3_600, 120)).toBe(50);
    expect(focusTargetPercent(99_999, 120)).toBe(100);
    expect(focusTargetPercent(-5, 120)).toBe(0);
    expect(focusTargetPercent(3_600, 0)).toBeNull();
  });

  it('estimates the clock offset from a round trip', () => {
    expect(clockOffsetMs(10_500, 1_000, 1_200)).toBe(9_400);
    expect(clockOffsetMs(1_000, 1_000, 900)).toBe(0);
  });
});
