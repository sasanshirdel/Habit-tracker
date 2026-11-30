/**
 * Focus sessions and the Pomodoro timer (backlog P5-01, ADR-0049): the contracts of the `/focus`
 * API. A session is one segment of the cycle — a focus block or a short / long break — timed by
 * server timestamps (`startedAt`, `pausedAt`, `pausedMs`), never by a client counter. The pure
 * state machine is `@habit/habit-engine` (`focusTimerView`, `applyFocusEvent`, …).
 */

export const FOCUS_KINDS = ['focus', 'short_break', 'long_break'] as const;
export type FocusKind = (typeof FOCUS_KINDS)[number];

export const FOCUS_STATUSES = ['active', 'completed', 'abandoned'] as const;
export type FocusStatus = (typeof FOCUS_STATUSES)[number];

/** Bounds of the timer settings and of the history list (equal to the engine's, tested). */
export const FOCUS_SETTINGS_LIMITS = {
  focusMinutes: { min: 5, max: 120, default: 25 },
  shortBreakMinutes: { min: 1, max: 60, default: 5 },
  longBreakMinutes: { min: 1, max: 60, default: 15 },
  longBreakEvery: { min: 2, max: 12, default: 4 },
  dailyTargetMinutes: { min: 0, max: 960, default: 120 },
} as const;

export const FOCUS_LIMITS = {
  extendMinMinutes: 1,
  extendMaxMinutes: 60,
  maxPlannedMinutes: 240,
  noteMaxLength: 500,
  historyDefault: 20,
  historyMax: 100,
  /** The longest history range, in days. */
  historyRangeMaxDays: 366,
  /** A segment paused this long is abandoned at its pause, in hours. */
  staleAfterHours: 12,
} as const;

export interface FocusSettings {
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  /** A long break follows every N-th focus block of a cycle. */
  longBreakEvery: number;
  /** 0 = no daily target. */
  dailyTargetMinutes: number;
  /** Start the break as soon as a focus block ends. */
  autoStartBreaks: boolean;
  /** Play a sound at the end of a phase (the web app honours it). */
  soundEnabled: boolean;
  /** 0 = the defaults, never saved. */
  version: number;
  updatedAt: string | null;
}

export interface FocusLinkRef {
  id: string;
  title: string;
}

export interface FocusSession {
  id: string;
  kind: FocusKind;
  status: FocusStatus;
  task: FocusLinkRef | null;
  goal: FocusLinkRef | null;
  startedAt: string;
  /** Set once it ended; a block that ran out ends at its natural end. */
  endedAt: string | null;
  /** Planned length in minutes, extensions included. */
  plannedMinutes: number;
  /** Time counted, capped at the planned length; `null` while active. */
  actualSeconds: number | null;
  /** Ended pauses, in milliseconds (the open pause is `pausedAt` → now). */
  pausedMs: number;
  /** When the current pause began; `null` unless active and paused. */
  pausedAt: string | null;
  interruptions: number;
  note: string | null;
  version: number;
}

export interface FocusDayTotals {
  /** Today in the profile time zone. */
  date: string;
  /** Focus seconds of completed focus blocks started today. */
  focusSeconds: number;
  completedSessions: number;
  abandonedSessions: number;
  targetMinutes: number;
  /** Whole percent of the target (rounded down, ≤ 100); `null` without a target. */
  targetPercent: number | null;
}

export interface FocusState {
  /** The server clock when this was read (the client corrects its countdown with it). */
  serverNow: string;
  timeZone: string;
  active: FocusSession | null;
  /** The most recent ended segment (what the timer offers next depends on it). */
  lastEnded: FocusSession | null;
  settings: FocusSettings;
  today: FocusDayTotals;
  cycle: {
    /** Completed focus blocks in the current cycle (today, since the last long break). */
    completedInCycle: number;
    /**
     * The break after the cycle's latest completed focus block (long after every
     * `longBreakEvery`-th); with none completed yet, a short break.
     */
    nextBreakKind: 'short_break' | 'long_break';
  };
}

export interface FocusSessionList {
  items: FocusSession[];
  nextCursor: string | null;
  /** Totals of completed and abandoned focus blocks in the whole range. */
  totals: { focusSeconds: number; completedSessions: number; abandonedSessions: number };
  from: string;
  to: string;
}
