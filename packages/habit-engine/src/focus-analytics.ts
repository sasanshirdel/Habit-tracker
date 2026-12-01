/**
 * Focus analytics (backlog P5-02, ADR-0050): totals, trends and distributions of a user's focus
 * blocks over a range of local dates. Pure and deterministic — no I/O, no clock; the same
 * segments in any order give the same numbers.
 *
 * Rules (ADR-0050, building on ADR-0049 / ROADMAP #39):
 * - Only **focus** segments count; breaks never do. Active segments are ignored — the API
 *   settles the active segment first, so an expired block is already completed with its plan.
 * - **Focus time** is the counted seconds of **completed** blocks (`actualSeconds`, capped at the
 *   plan, pauses excluded). Abandoned blocks are counted as blocks but add no time.
 * - A block's counted seconds are spread over its wall-clock span `[startedAt, endedAt]` in
 *   proportion to time, cut at **local hour boundaries** in the profile time zone (so a block
 *   that crosses midnight is split between the two local days, and the hour-of-day chart sees
 *   where the time fell). Integer seconds are allotted by cumulative flooring, so the pieces of a
 *   block always add up to exactly its counted seconds. Pauses are not located in time (only
 *   their total is stored), which is why the spread is proportional.
 * - **Block counts** (completed, abandoned, planned and counted seconds, average length, top
 *   lists' block counts) go to the local date the block **started** on, like the timer's "today"
 *   and the history list (ADR-0049).
 * - The daily target is the user's current setting (no history of targets is stored); a day
 *   meets it when its focus time ≥ target minutes × 60. Target 0 = no target: no day meets it.
 * - The comparison period is the equal-length range just before `from`.
 */
import type { WeekStart } from '@habit/localization';
import { addDays, daysBetween, isLocalDate, parseLocalDate } from './dates.js';
import {
  FOCUS_KINDS,
  FOCUS_LIMITS,
  FOCUS_STATUSES,
  type FocusKind,
  type FocusStatus,
} from './focus.js';
import { assertWeekStart, weekOf } from './periods.js';
import { wallClockMs } from './reminders.js';
import { isTimeZone, localDateAt } from './time-zone.js';

const HOUR_MS = 3_600_000;

export const FOCUS_ANALYTICS_LIMITS = {
  /** Longest range, in days (inclusive of both ends). */
  maxRangeDays: 366,
  /** Length of the top task and goal lists. */
  topItems: 5,
  /** Most segments one computation takes (a year of very busy days). */
  maxSegments: 50_000,
} as const;

/** One stored segment, as the API reads it. Instants are epoch milliseconds. */
export interface FocusAnalyticsSegment {
  id: string;
  kind: FocusKind;
  status: FocusStatus;
  startedAt: number;
  /** `null` only while active. */
  endedAt: number | null;
  plannedMinutes: number;
  /** Counted seconds (capped at the plan); `null` only while active. */
  actualSeconds: number | null;
  taskId: string | null;
  goalId: string | null;
}

export interface FocusAnalyticsInput {
  segments: readonly FocusAnalyticsSegment[];
  /** First and last local date of the range (inclusive). */
  from: string;
  to: string;
  /** The profile's IANA time zone. */
  timeZone: string;
  weekStart: WeekStart;
  /** The current daily target (0 = none). */
  dailyTargetMinutes: number;
  /** The user's local today: an unfinished today does not break the current streak. */
  today?: string | null;
}

export interface FocusAnalyticsDay {
  date: string;
  focusSeconds: number;
  completedBlocks: number;
  abandonedBlocks: number;
  metTarget: boolean;
}

export interface FocusAnalyticsWeek {
  /** The week's first and last date, clipped to the range. */
  start: string;
  end: string;
  focusSeconds: number;
  completedBlocks: number;
}

export interface FocusAnalyticsLink {
  id: string;
  focusSeconds: number;
  completedBlocks: number;
}

export interface FocusAnalyticsPeriodTotals {
  from: string;
  to: string;
  focusSeconds: number;
  completedBlocks: number;
  abandonedBlocks: number;
}

export interface FocusAnalytics {
  from: string;
  to: string;
  dayCount: number;
  focusSeconds: number;
  completedBlocks: number;
  abandonedBlocks: number;
  /** Completed + abandoned blocks started in the range. */
  startedBlocks: number;
  /** completed ÷ started × 100, rounded; `null` when nothing started. */
  completionPercent: number | null;
  /** Planned length of the blocks started in the range (completed and abandoned), seconds. */
  plannedSeconds: number;
  /** Counted seconds of the completed blocks started in the range. */
  completedSeconds: number;
  /** completedSeconds ÷ completedBlocks, rounded; `null` without completed blocks. */
  averageBlockSeconds: number | null;
  /** focusSeconds ÷ dayCount, rounded. */
  dailyAverageSeconds: number;
  /** Days with any focus time. */
  activeDays: number;
  target: {
    dailyTargetMinutes: number;
    daysMet: number;
    /** Run of met days ending on `to` (or the day before, while `to` is an unmet today). */
    currentStreak: number;
    longestStreak: number;
  };
  /** The day with the most focus time (earliest on a tie); `null` without any. */
  bestDay: { date: string; focusSeconds: number } | null;
  days: FocusAnalyticsDay[];
  weeks: FocusAnalyticsWeek[];
  /** Focus seconds by local hour of day, 0–23. */
  hours: number[];
  topTasks: FocusAnalyticsLink[];
  topGoals: FocusAnalyticsLink[];
  previous: FocusAnalyticsPeriodTotals;
  /** (focusSeconds − previous) ÷ previous × 100, rounded; `null` when the previous had none. */
  trendPercent: number | null;
}

export class FocusAnalyticsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FocusAnalyticsInputError';
  }
}

/** A piece of a block's wall-clock span inside one local hour. */
interface Piece {
  date: string;
  hour: number;
  ms: number;
}

/** Cuts `[start, end)` at local hour boundaries in `timeZone`. */
function localHourPieces(start: number, end: number, timeZone: string): Piece[] {
  const pieces: Piece[] = [];
  let t = start;
  while (t < end) {
    const wall = wallClockMs(t, timeZone) + (((t % 1000) + 1000) % 1000);
    const hourStart = Math.floor(wall / HOUR_MS) * HOUR_MS;
    const step = Math.max(1, hourStart + HOUR_MS - wall);
    const next = Math.min(end, t + step);
    const d = new Date(hourStart);
    pieces.push({
      date: d.toISOString().slice(0, 10),
      hour: d.getUTCHours(),
      ms: next - t,
    });
    t = next;
  }
  return pieces;
}

/** Splits `seconds` over the pieces in proportion to their length (exact integer sum). */
function allot(seconds: number, pieces: readonly Piece[]): number[] {
  const total = pieces.reduce((sum, p) => sum + p.ms, 0);
  if (total <= 0) return pieces.map((_, i) => (i === 0 ? seconds : 0));
  const out: number[] = [];
  let acc = 0;
  let given = 0;
  for (const piece of pieces) {
    acc += piece.ms;
    const upto = Math.floor((seconds * acc) / total);
    out.push(upto - given);
    given = upto;
  }
  return out;
}

function assertInput(input: FocusAnalyticsInput): void {
  if (!isLocalDate(input.from) || !isLocalDate(input.to)) {
    throw new FocusAnalyticsInputError('from and to must be YYYY-MM-DD');
  }
  parseLocalDate(input.from, 'from');
  parseLocalDate(input.to, 'to');
  const span = daysBetween(input.from, input.to);
  if (span < 0 || span >= FOCUS_ANALYTICS_LIMITS.maxRangeDays) {
    throw new FocusAnalyticsInputError(
      `from must be on or before to, at most ${FOCUS_ANALYTICS_LIMITS.maxRangeDays} days`,
    );
  }
  if (!isTimeZone(input.timeZone)) {
    throw new FocusAnalyticsInputError('timeZone must be an IANA time zone');
  }
  assertWeekStart(input.weekStart);
  const target = FOCUS_LIMITS.dailyTargetMinutes;
  if (
    !Number.isInteger(input.dailyTargetMinutes) ||
    input.dailyTargetMinutes < target.min ||
    input.dailyTargetMinutes > target.max
  ) {
    throw new FocusAnalyticsInputError(`dailyTargetMinutes must be ${target.min}–${target.max}`);
  }
  if (input.today != null && !isLocalDate(input.today)) {
    throw new FocusAnalyticsInputError('today must be YYYY-MM-DD');
  }
  if (input.segments.length > FOCUS_ANALYTICS_LIMITS.maxSegments) {
    throw new FocusAnalyticsInputError('too many segments');
  }
  for (const s of input.segments) {
    if (
      !FOCUS_KINDS.includes(s.kind) ||
      !FOCUS_STATUSES.includes(s.status) ||
      !Number.isFinite(s.startedAt) ||
      (s.endedAt !== null && (!Number.isFinite(s.endedAt) || s.endedAt < s.startedAt)) ||
      (s.actualSeconds !== null && (!Number.isInteger(s.actualSeconds) || s.actualSeconds < 0)) ||
      !Number.isInteger(s.plannedMinutes) ||
      s.plannedMinutes < 0
    ) {
      throw new FocusAnalyticsInputError(`invalid segment ${s.id}`);
    }
  }
}

interface Totals {
  seconds: Map<string, number>;
  completed: Map<string, number>;
  abandoned: Map<string, number>;
}

function bump(map: Map<string, number>, key: string, by: number): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function topOf(seconds: Map<string, number>, blocks: Map<string, number>): FocusAnalyticsLink[] {
  const ids = new Set([...seconds.keys(), ...blocks.keys()]);
  return [...ids]
    .map((id) => ({
      id,
      focusSeconds: seconds.get(id) ?? 0,
      completedBlocks: blocks.get(id) ?? 0,
    }))
    .filter((l) => l.focusSeconds > 0)
    .sort((a, b) => b.focusSeconds - a.focusSeconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, FOCUS_ANALYTICS_LIMITS.topItems);
}

/** The focus analytics of `from`..`to` (ADR-0050). Throws `FocusAnalyticsInputError`. */
export function focusAnalytics(input: FocusAnalyticsInput): FocusAnalytics {
  assertInput(input);
  const { from, to, timeZone } = input;
  const dayCount = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(from, -dayCount);
  const inRange = (date: string) => date >= from && date <= to;
  const inPrev = (date: string) => date >= prevFrom && date <= prevTo;

  const totals: Totals = { seconds: new Map(), completed: new Map(), abandoned: new Map() };
  const hours: number[] = Array.from({ length: 24 }, () => 0);
  const taskSeconds = new Map<string, number>();
  const taskBlocks = new Map<string, number>();
  const goalSeconds = new Map<string, number>();
  const goalBlocks = new Map<string, number>();
  let plannedSeconds = 0;
  let completedSeconds = 0;

  const segments = [...input.segments]
    .filter((s) => s.kind === 'focus' && s.status !== 'active' && s.endedAt !== null)
    .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const s of segments) {
    const startDate = localDateAt(s.startedAt, timeZone);
    const counted = s.status === 'completed' ? (s.actualSeconds ?? 0) : 0;
    if (inRange(startDate) || inPrev(startDate)) {
      bump(s.status === 'completed' ? totals.completed : totals.abandoned, startDate, 1);
    }
    if (inRange(startDate)) {
      plannedSeconds += s.plannedMinutes * 60;
      if (s.status === 'completed') {
        completedSeconds += counted;
        if (s.taskId) bump(taskBlocks, s.taskId, 1);
        if (s.goalId) bump(goalBlocks, s.goalId, 1);
      }
    }
    if (counted <= 0) continue;
    const pieces = localHourPieces(s.startedAt, s.endedAt ?? s.startedAt, timeZone);
    if (pieces.length === 0) {
      // A zero-length span (clock quirk): all of it at the start instant.
      pieces.push({
        date: startDate,
        hour: new Date(wallClockMs(s.startedAt, timeZone)).getUTCHours(),
        ms: 0,
      });
    }
    const shares = allot(counted, pieces);
    pieces.forEach((piece, i) => {
      const share = shares[i] ?? 0;
      if (share === 0) return;
      if (inRange(piece.date)) {
        bump(totals.seconds, piece.date, share);
        hours[piece.hour] = (hours[piece.hour] ?? 0) + share;
        if (s.taskId) bump(taskSeconds, s.taskId, share);
        if (s.goalId) bump(goalSeconds, s.goalId, share);
      } else if (inPrev(piece.date)) {
        bump(totals.seconds, piece.date, share);
      }
    });
  }

  const targetSeconds = input.dailyTargetMinutes * 60;
  const days: FocusAnalyticsDay[] = [];
  for (let i = 0; i < dayCount; i += 1) {
    const date = addDays(from, i);
    const focusSeconds = totals.seconds.get(date) ?? 0;
    days.push({
      date,
      focusSeconds,
      completedBlocks: totals.completed.get(date) ?? 0,
      abandonedBlocks: totals.abandoned.get(date) ?? 0,
      metTarget: targetSeconds > 0 && focusSeconds >= targetSeconds,
    });
  }

  const sum = (pick: (d: FocusAnalyticsDay) => number) => days.reduce((n, d) => n + pick(d), 0);
  const focusSeconds = sum((d) => d.focusSeconds);
  const completedBlocks = sum((d) => d.completedBlocks);
  const abandonedBlocks = sum((d) => d.abandonedBlocks);
  const startedBlocks = completedBlocks + abandonedBlocks;

  let previousSeconds = 0;
  let previousCompleted = 0;
  let previousAbandoned = 0;
  for (let i = 0; i < dayCount; i += 1) {
    const date = addDays(prevFrom, i);
    previousSeconds += totals.seconds.get(date) ?? 0;
    previousCompleted += totals.completed.get(date) ?? 0;
    previousAbandoned += totals.abandoned.get(date) ?? 0;
  }

  let longestStreak = 0;
  let run = 0;
  for (const day of days) {
    run = day.metTarget ? run + 1 : 0;
    longestStreak = Math.max(longestStreak, run);
  }
  let currentStreak = 0;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const day = days[i] as FocusAnalyticsDay;
    if (day.metTarget) currentStreak += 1;
    else if (i === days.length - 1 && day.date === input.today) continue;
    else break;
  }

  let bestDay: FocusAnalytics['bestDay'] = null;
  for (const day of days) {
    if (day.focusSeconds > 0 && (bestDay === null || day.focusSeconds > bestDay.focusSeconds)) {
      bestDay = { date: day.date, focusSeconds: day.focusSeconds };
    }
  }

  const weeks: FocusAnalyticsWeek[] = [];
  let weekKey: number | null = null;
  for (const day of days) {
    const key = weekOf(parseLocalDate(day.date), input.weekStart).start;
    const last = weeks.at(-1);
    if (last && key === weekKey) {
      last.end = day.date;
      last.focusSeconds += day.focusSeconds;
      last.completedBlocks += day.completedBlocks;
    } else {
      weekKey = key;
      weeks.push({
        start: day.date,
        end: day.date,
        focusSeconds: day.focusSeconds,
        completedBlocks: day.completedBlocks,
      });
    }
  }

  return {
    from,
    to,
    dayCount,
    focusSeconds,
    completedBlocks,
    abandonedBlocks,
    startedBlocks,
    completionPercent:
      startedBlocks > 0 ? Math.round((completedBlocks * 100) / startedBlocks) : null,
    plannedSeconds,
    completedSeconds,
    averageBlockSeconds:
      completedBlocks > 0 ? Math.round(completedSeconds / completedBlocks) : null,
    dailyAverageSeconds: Math.round(focusSeconds / dayCount),
    activeDays: days.filter((d) => d.focusSeconds > 0).length,
    target: {
      dailyTargetMinutes: input.dailyTargetMinutes,
      daysMet: days.filter((d) => d.metTarget).length,
      currentStreak,
      longestStreak,
    },
    bestDay,
    days,
    weeks,
    hours,
    topTasks: topOf(taskSeconds, taskBlocks),
    topGoals: topOf(goalSeconds, goalBlocks),
    previous: {
      from: prevFrom,
      to: prevTo,
      focusSeconds: previousSeconds,
      completedBlocks: previousCompleted,
      abandonedBlocks: previousAbandoned,
    },
    trendPercent:
      previousSeconds > 0
        ? Math.round(((focusSeconds - previousSeconds) * 100) / previousSeconds)
        : null,
  };
}
