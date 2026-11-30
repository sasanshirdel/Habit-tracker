/**
 * Focus sessions and the Pomodoro timer (backlog P5-01, ADR-0049). Pure: no I/O and no clock —
 * every function takes `now` (epoch milliseconds) from the caller. The API passes the server's
 * clock (the authority for what gets recorded); the web passes its own clock corrected by
 * `clockOffsetMs` only to draw the countdown.
 *
 * Model (ADR-0049 §1):
 * - A **segment** is one phase of the cycle: `focus`, `short_break` or `long_break`. Its timing is
 *   stored as timestamps — `startedAt`, `pausedAt` (set while paused) and `pausedMs` (pauses that
 *   have ended) — never as a counter that a sleeping tab could miss.
 * - **Elapsed** time = wall time since `startedAt` minus paused time; it freezes while paused.
 * - A running segment **ends naturally** at `startedAt + pausedMs + planned`. A timer read later
 *   (the tab slept, the browser closed) is settled at that instant: the segment is completed then,
 *   and a focus segment is credited exactly its planned length, never the overrun.
 * - A segment paused for longer than `FOCUS_LIMITS.staleAfterMs` is abandoned at its pause.
 * - After the `longBreakEvery`-th completed focus segment of a cycle the break is long, otherwise
 *   short.
 */

export const FOCUS_KINDS = ['focus', 'short_break', 'long_break'] as const;
export type FocusKind = (typeof FOCUS_KINDS)[number];

export const FOCUS_STATUSES = ['active', 'completed', 'abandoned'] as const;
export type FocusStatus = (typeof FOCUS_STATUSES)[number];

const MINUTE_MS = 60_000;

/** Bounds and defaults of the timer settings (ADR-0049 §2). */
export const FOCUS_LIMITS = {
  focusMinutes: { min: 5, max: 120, default: 25 },
  shortBreakMinutes: { min: 1, max: 60, default: 5 },
  longBreakMinutes: { min: 1, max: 60, default: 15 },
  longBreakEvery: { min: 2, max: 12, default: 4 },
  /** 0 = no daily target. */
  dailyTargetMinutes: { min: 0, max: 960, default: 120 },
  /** One extension, in minutes. */
  extendMinutes: { min: 1, max: 60 },
  /** A segment's planned length, extensions included, never exceeds this. */
  maxPlannedMinutes: 240,
  /** A segment paused this long is abandoned at its pause (12 hours). */
  staleAfterMs: 12 * 60 * MINUTE_MS,
} as const;

export interface FocusSettingsInput {
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  longBreakEvery: number;
  dailyTargetMinutes: number;
}

export const FOCUS_DEFAULT_SETTINGS: Readonly<FocusSettingsInput> = Object.freeze({
  focusMinutes: FOCUS_LIMITS.focusMinutes.default,
  shortBreakMinutes: FOCUS_LIMITS.shortBreakMinutes.default,
  longBreakMinutes: FOCUS_LIMITS.longBreakMinutes.default,
  longBreakEvery: FOCUS_LIMITS.longBreakEvery.default,
  dailyTargetMinutes: FOCUS_LIMITS.dailyTargetMinutes.default,
});

/** The stored timing of one active segment. Instants are epoch milliseconds. */
export interface FocusTimer {
  kind: FocusKind;
  startedAt: number;
  /** Planned length in whole minutes, extensions included. */
  plannedMinutes: number;
  /** When the current pause began; `null` while running. */
  pausedAt: number | null;
  /** Total length of the pauses that have ended. */
  pausedMs: number;
  /** Number of pauses so far. */
  interruptions: number;
}

export type FocusPhase = 'running' | 'paused' | 'ended';

export interface FocusTimerView {
  phase: FocusPhase;
  /** Time counted so far (pauses excluded), never negative. */
  elapsedMs: number;
  /** Time left of the planned length, never negative. */
  remainingMs: number;
  plannedMs: number;
  /** Elapsed time beyond the planned length (0 unless `ended`). */
  overrunMs: number;
  /** The natural end instant; `null` while paused. */
  endsAt: number | null;
}

/** How a segment ended. */
export interface FocusEnding {
  status: Exclude<FocusStatus, 'active'>;
  endedAt: number;
  /** Seconds counted (pauses excluded), capped at the planned length. */
  actualSeconds: number;
  /** Time spent paused, in milliseconds and in whole seconds. */
  pausedMs: number;
  pausedSeconds: number;
  interruptions: number;
}

export type FocusEvent =
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'extend'; minutes: number }
  | { type: 'complete' }
  | { type: 'abandon' };

export type FocusTransition =
  { kind: 'timer'; timer: FocusTimer } | { kind: 'ended'; ending: FocusEnding };

export type FocusTransitionErrorCode =
  'already_paused' | 'not_paused' | 'phase_over' | 'extend_limit' | 'invalid_input';

export class FocusInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FocusInputError';
  }
}

/** A transition the timer's state does not allow (the API answers 409 with `code`). */
export class FocusTransitionError extends Error {
  constructor(
    readonly code: FocusTransitionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FocusTransitionError';
  }
}

const isWhole = (value: number, min: number, max: number) =>
  Number.isInteger(value) && value >= min && value <= max;

/** Throws `FocusInputError` unless every setting is a whole number within `FOCUS_LIMITS`. */
export function assertFocusSettings(settings: FocusSettingsInput): void {
  for (const key of [
    'focusMinutes',
    'shortBreakMinutes',
    'longBreakMinutes',
    'longBreakEvery',
    'dailyTargetMinutes',
  ] as const) {
    const { min, max } = FOCUS_LIMITS[key];
    if (!isWhole(settings[key], min, max)) {
      throw new FocusInputError(`${key} must be a whole number from ${min} to ${max}`);
    }
  }
}

function assertTimer(timer: FocusTimer): void {
  if (!FOCUS_KINDS.includes(timer.kind)) throw new FocusInputError('kind is not a focus kind');
  if (!Number.isFinite(timer.startedAt)) throw new FocusInputError('startedAt must be an instant');
  if (!isWhole(timer.plannedMinutes, 1, FOCUS_LIMITS.maxPlannedMinutes)) {
    throw new FocusInputError('plannedMinutes is out of range');
  }
  if (!Number.isFinite(timer.pausedMs) || timer.pausedMs < 0) {
    throw new FocusInputError('pausedMs must not be negative');
  }
  if (timer.pausedAt !== null && !Number.isFinite(timer.pausedAt)) {
    throw new FocusInputError('pausedAt must be an instant');
  }
  if (!Number.isInteger(timer.interruptions) || timer.interruptions < 0) {
    throw new FocusInputError('interruptions must not be negative');
  }
}

/**
 * The timer at `now`. A clock behind `startedAt` (skew) reads as 0 elapsed, and a pause that
 * appears to start before the segment is treated as starting with it.
 */
export function focusTimerView(timer: FocusTimer, now: number): FocusTimerView {
  assertTimer(timer);
  const plannedMs = timer.plannedMinutes * MINUTE_MS;
  const at = Math.max(now, timer.startedAt);
  const until = timer.pausedAt === null ? at : Math.max(timer.startedAt, timer.pausedAt);
  const elapsedMs = Math.max(0, until - timer.startedAt - timer.pausedMs);
  if (timer.pausedAt !== null) {
    return {
      phase: 'paused',
      elapsedMs,
      remainingMs: Math.max(0, plannedMs - elapsedMs),
      plannedMs,
      overrunMs: 0,
      endsAt: null,
    };
  }
  const endsAt = timer.startedAt + timer.pausedMs + plannedMs;
  const ended = elapsedMs >= plannedMs;
  return {
    phase: ended ? 'ended' : 'running',
    elapsedMs,
    remainingMs: Math.max(0, plannedMs - elapsedMs),
    plannedMs,
    overrunMs: Math.max(0, elapsedMs - plannedMs),
    endsAt,
  };
}

const toSeconds = (ms: number) => Math.floor(ms / 1000);

function ending(
  timer: FocusTimer,
  status: FocusEnding['status'],
  endedAt: number,
  elapsedMs: number,
  pausedMs: number,
): FocusEnding {
  return {
    status,
    endedAt,
    actualSeconds: toSeconds(Math.min(elapsedMs, timer.plannedMinutes * MINUTE_MS)),
    pausedMs,
    pausedSeconds: toSeconds(pausedMs),
    interruptions: timer.interruptions,
  };
}

/**
 * Ends a segment that ran out or went stale before `now`, as if it had been settled at that
 * moment; `null` while it is still live. Callers settle before every read and every event.
 */
export function settleFocusTimer(
  timer: FocusTimer,
  now: number,
  staleAfterMs: number = FOCUS_LIMITS.staleAfterMs,
): FocusEnding | null {
  const view = focusTimerView(timer, now);
  if (view.phase === 'ended') {
    // Completed at its natural end, credited exactly the planned length (no overrun).
    return ending(timer, 'completed', view.endsAt!, view.plannedMs, timer.pausedMs);
  }
  if (view.phase === 'paused') {
    const pausedAt = Math.max(timer.startedAt, timer.pausedAt!);
    if (now - pausedAt >= staleAfterMs) {
      return ending(timer, 'abandoned', pausedAt, view.elapsedMs, timer.pausedMs);
    }
  }
  return null;
}

/**
 * Applies `event` at `now`. Throws `FocusTransitionError` when the timer's state does not allow
 * it. A segment that already ran out can only be completed (at its natural end).
 */
export function applyFocusEvent(
  timer: FocusTimer,
  event: FocusEvent,
  now: number,
): FocusTransition {
  const view = focusTimerView(timer, now);
  const at = Math.max(now, timer.startedAt);
  if (view.phase === 'ended') {
    if (event.type === 'complete') {
      return {
        kind: 'ended',
        ending: ending(timer, 'completed', view.endsAt!, view.plannedMs, timer.pausedMs),
      };
    }
    throw new FocusTransitionError('phase_over', 'the segment has already run out');
  }
  const paused = view.phase === 'paused';
  switch (event.type) {
    case 'pause':
      if (paused) throw new FocusTransitionError('already_paused', 'the segment is paused');
      return {
        kind: 'timer',
        timer: { ...timer, pausedAt: at, interruptions: timer.interruptions + 1 },
      };
    case 'resume': {
      if (!paused) throw new FocusTransitionError('not_paused', 'the segment is not paused');
      const pauseStart = Math.max(timer.startedAt, timer.pausedAt!);
      return {
        kind: 'timer',
        timer: { ...timer, pausedAt: null, pausedMs: timer.pausedMs + (at - pauseStart) },
      };
    }
    case 'extend': {
      const { min, max } = FOCUS_LIMITS.extendMinutes;
      if (!isWhole(event.minutes, min, max)) {
        throw new FocusTransitionError('invalid_input', `minutes must be ${min}–${max}`);
      }
      const plannedMinutes = timer.plannedMinutes + event.minutes;
      if (plannedMinutes > FOCUS_LIMITS.maxPlannedMinutes) {
        throw new FocusTransitionError(
          'extend_limit',
          `a segment lasts at most ${FOCUS_LIMITS.maxPlannedMinutes} minutes`,
        );
      }
      return { kind: 'timer', timer: { ...timer, plannedMinutes } };
    }
    case 'complete':
    case 'abandon': {
      const pausedMs =
        timer.pausedMs + (paused ? at - Math.max(timer.startedAt, timer.pausedAt!) : 0);
      return {
        kind: 'ended',
        ending: ending(
          timer,
          event.type === 'complete' ? 'completed' : 'abandoned',
          at,
          view.elapsedMs,
          pausedMs,
        ),
      };
    }
    default:
      throw new FocusTransitionError('invalid_input', 'unknown event');
  }
}

/**
 * The break that follows a completed focus segment, given how many focus segments the current
 * cycle has completed including that one (≥ 1): long after every `longBreakEvery`-th.
 */
export function nextBreakKind(
  completedInCycle: number,
  longBreakEvery: number,
): 'short_break' | 'long_break' {
  if (!Number.isInteger(completedInCycle) || completedInCycle < 1) {
    throw new FocusInputError('completedInCycle must be a whole number ≥ 1');
  }
  const { min, max } = FOCUS_LIMITS.longBreakEvery;
  if (!isWhole(longBreakEvery, min, max)) {
    throw new FocusInputError(`longBreakEvery must be ${min}–${max}`);
  }
  return completedInCycle % longBreakEvery === 0 ? 'long_break' : 'short_break';
}

/** Planned minutes of a new segment of `kind` under `settings`. */
export function plannedMinutesFor(kind: FocusKind, settings: FocusSettingsInput): number {
  if (kind === 'focus') return settings.focusMinutes;
  if (kind === 'short_break') return settings.shortBreakMinutes;
  if (kind === 'long_break') return settings.longBreakMinutes;
  throw new FocusInputError('kind is not a focus kind');
}

/** Whole percent (rounded down, at most 100) of a daily target; `null` without a target. */
export function focusTargetPercent(focusSeconds: number, targetMinutes: number): number | null {
  if (targetMinutes <= 0) return null;
  return Math.min(100, Math.floor((Math.max(0, focusSeconds) * 100) / (targetMinutes * 60)));
}

/**
 * Server clock minus client clock, from a reply carrying `serverNow` to a request sent at
 * `sentAt` and received at `receivedAt` (client clock): the round trip is assumed symmetric.
 */
export function clockOffsetMs(serverNow: number, sentAt: number, receivedAt: number): number {
  return Math.round(serverNow - (sentAt + Math.max(sentAt, receivedAt)) / 2);
}
