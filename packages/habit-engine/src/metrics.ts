/**
 * Streaks and consistency metrics (backlog P3-05, ADR-0034, `docs/metrics.md`): current, longest
 * and historical streaks, completion rate, and weekly / monthly consistency of one habit, derived
 * from the occurrence statuses of P3-04 (`computeStatuses`, ADR-0031).
 *
 * Like the rest of the engine this is pure and deterministic: no clock (today is an argument), no
 * I/O, no dependency. Every number shown to a user about streaks and consistency comes from here.
 *
 * Definitions (the full text with worked examples is `docs/metrics.md`):
 *
 * - **Unit.** Day habits (every type but `frequency`) count **scheduled days**; frequency habits
 *   ("N times per week/month") count **periods** — calendar weeks or months of a version, judged as
 *   a whole by P3-04. A calendar period split by a schedule change is one unit.
 * - **Outcome of a unit** (only units that started on or before today exist):
 *   - day: Completed → `completed`; Missed → `missed`; Due (today, or a past day still within its
 *     grace days) → `open`; Skipped → `excused`; Paused and Not scheduled days are not units.
 *   - period: `met` → `completed`; `missed` → `missed`; `in_progress` → `open`; `not_required`
 *     → `excused`. A split period is `missed` if any part is, else `open` if any part is, else
 *     `completed` if any part is met, else `excused`.
 * - **Streak (run):** a maximal sequence of `completed` units with no `missed` unit between them;
 *   `open` and `excused` units, paused and unscheduled days are transparent — they neither break
 *   nor extend a run. Its **length** is the number of completed units (days or periods), not of
 *   calendar days. The **current streak** is the last run if no `missed` unit follows it, else 0
 *   (so a day still Due today or within its grace days does not break it). The **longest
 *   streak** is the longest run (the most recent one on a tie).
 * - **Completion rate** over a window: `completed ÷ (completed + missed)` in occurrences — a day
 *   unit is one occurrence; a period unit counts its target (after skips) and `min(done, target)`
 *   of it as completed. `open` and `excused` units are left out; `null` when nothing was judged.
 * - **Weekly / monthly consistency:** the same summary per calendar week (the user's week start)
 *   or month (the user's calendar: Gregorian or Solar Hijri) of the window. Each unit belongs to
 *   the bucket of its **attribution date**: a day's own date, a period's last covered day (or
 *   today while the period runs).
 * - **History:** streaks look at most {@link METRICS_LIMITS.historyMaxDays} days back from today
 *   (`history.complete` says whether that reached the habit's start); the rate and the series look
 *   at the requested window only, and never after today.
 */
import type { CalendarSystem, WeekStart } from '@habit/localization';
import { ENGINE_DATE_MAX, ENGINE_DATE_MIN, formatLocalDate, parseLocalDate } from './dates.js';
import { ScheduleInputError } from './errors.js';
import { assertCalendar, assertWeekStart, periodOfDay, type PeriodKind } from './periods.js';
import type { ScheduleInput } from './schedule.js';
import { computeStatuses, statusRecordRange, type StatusInput } from './status.js';

/** Bounds of the metrics computation (ADR-0034). */
export const METRICS_LIMITS = {
  /** Days back from today (today included) that streaks look at: five years, leap days included. */
  historyMaxDays: 1830,
} as const;

/** What a habit's streaks count: scheduled days, or "N times per period" periods. */
export type MetricsUnit = 'day' | 'period';

export interface MetricsInput extends Omit<StatusInput, 'range'> {
  /**
   * Inclusive window of the completion rate, the weekly/monthly series and the listed streaks.
   * Days after `today` contribute nothing (they have not happened).
   */
  range: { from: string; to: string };
  /** First day of the weeks of the weekly series (the user's preference now). */
  weekStart: WeekStart;
  /** Calendar of the months of the monthly series (the user's preference now). */
  calendar: CalendarSystem;
  /** Overrides {@link METRICS_LIMITS.historyMaxDays} (tests). */
  historyMaxDays?: number;
}

/** One streak: consecutive completed units with no missed unit between them. */
export interface StreakRun {
  /** First day of the first completed unit (a day, or the first covered day of a period). */
  start: string;
  /** Last day of the last completed unit (a day, or the last covered day of a period). */
  end: string;
  /** Completed units (days or periods) in the run. */
  length: number;
  /** No missed unit follows the run up to today. */
  current: boolean;
  /** The run reaches the start of a capped history: it may have begun earlier. */
  truncated: boolean;
}

/** The current or longest streak; `length` 0 with `start`/`end` `null` when there is none. */
export interface StreakSummary {
  length: number;
  start: string | null;
  end: string | null;
  truncated: boolean;
}

/** Judged occurrences of a window. */
export interface CompletionSummary {
  /** Completed occurrences (days; for periods, completions counted up to each target). */
  completed: number;
  /** Required occurrences not completed in closed units (days; for periods, the shortfall). */
  missed: number;
  /** Skipped (excused) days. */
  skipped: number;
  /** Units still open (Due days; periods in progress): not judged yet. */
  open: number;
  /** `completed ÷ (completed + missed)`, or `null` when nothing was judged. */
  rate: number | null;
}

/** One calendar week or month of the window. */
export interface ConsistencyBucket extends CompletionSummary {
  /** First and last day of the calendar week/month (may extend beyond the window). */
  start: string;
  end: string;
  /** The window covers only part of the week/month. */
  partial: boolean;
}

export interface MetricsResult {
  today: string;
  unit: MetricsUnit;
  /** The requested window. */
  from: string;
  to: string;
  /** Days the streaks were computed over (`null` when the habit starts after today). */
  history: { from: string | null; to: string | null; complete: boolean };
  currentStreak: StreakSummary;
  longestStreak: StreakSummary;
  /** Streaks overlapping the window, in chronological order (within the history). */
  streaks: StreakRun[];
  /** Completion over the window up to today. */
  completion: CompletionSummary;
  weekly: ConsistencyBucket[];
  monthly: ConsistencyBucket[];
}

// ── Units ───────────────────────────────────────────────────────────────────────────────────────

type Outcome = 'completed' | 'missed' | 'open' | 'excused';

/** A scheduled day or a (merged) frequency period, as streaks and rates see it. */
interface Unit {
  /** Covered span: the day itself, or the period's first..last covered day. */
  from: number;
  to: number;
  /** Day whose bucket the unit belongs to. */
  attribution: number;
  outcome: Outcome;
  /** Occurrences achieved / required (judged units only; 0/0 for open and excused). */
  achieved: number;
  required: number;
  skipped: number;
}

const INF = Number.POSITIVE_INFINITY;

function windowOf(input: MetricsInput, from: number, to: number): StatusInput {
  return { ...input, range: { from: formatLocalDate(from), to: formatLocalDate(to) } };
}

/** Units of the days `from..to` (all ≤ today), sorted chronologically. */
function unitsOf(input: MetricsInput, from: number, to: number, today: number): Unit[] {
  const result = computeStatuses(windowOf(input, from, to));
  const units: Unit[] = [];
  if (input.habitType !== 'frequency') {
    result.days.forEach((d, i) => {
      const day = from + i;
      const base = { from: day, to: day, attribution: day, achieved: 0, required: 0, skipped: 0 };
      switch (d.status) {
        case 'completed':
          units.push({ ...base, outcome: 'completed', achieved: 1, required: 1 });
          break;
        case 'missed':
          units.push({ ...base, outcome: 'missed', required: 1 });
          break;
        case 'due':
          units.push({ ...base, outcome: 'open' });
          break;
        case 'skipped':
          units.push({ ...base, outcome: 'excused', skipped: 1 });
          break;
        case 'paused':
        case 'not_scheduled':
          break;
      }
    });
    return units;
  }

  // Frequency: one unit per calendar period (parts of one period split by versions merged).
  const versions = new Map(input.versions.map((v) => [v.id, v]));
  const habitFrom = parseLocalDate(input.startsOn);
  const habitTo = Math.min(
    input.endsOn === null ? INF : parseLocalDate(input.endsOn),
    input.archivedOn === undefined || input.archivedOn === null
      ? INF
      : parseLocalDate(input.archivedOn) - 1,
  );
  const groups = new Map<string, Unit & { parts: Outcome[] }>();
  for (const p of result.periods) {
    const v = versions.get(p.versionId)!;
    const coveredFrom = Math.max(
      parseLocalDate(p.start),
      parseLocalDate(v.effectiveFrom),
      habitFrom,
    );
    const coveredTo = Math.min(
      parseLocalDate(p.end),
      v.effectiveTo === null ? INF : parseLocalDate(v.effectiveTo) - 1,
      habitTo,
    );
    const part: Outcome =
      p.status === 'met'
        ? 'completed'
        : p.status === 'missed'
          ? 'missed'
          : p.status === 'in_progress'
            ? 'open'
            : 'excused';
    const judged = part === 'completed' || part === 'missed';
    const key = `${p.kind}:${p.start}:${p.end}`;
    const known = groups.get(key);
    const achieved = judged ? Math.min(p.completed, p.target) : 0;
    const required = judged ? p.target : 0;
    if (known) {
      known.from = Math.min(known.from, coveredFrom);
      known.to = Math.max(known.to, coveredTo);
      known.achieved += achieved;
      known.required += required;
      known.skipped += p.skippedDays;
      known.parts.push(part);
    } else {
      groups.set(key, {
        from: coveredFrom,
        to: coveredTo,
        attribution: 0,
        outcome: part,
        achieved,
        required,
        skipped: p.skippedDays,
        parts: [part],
      });
    }
  }
  for (const g of groups.values()) {
    const has = (o: Outcome) => g.parts.includes(o);
    const outcome: Outcome = has('missed')
      ? 'missed'
      : has('open')
        ? 'open'
        : has('completed')
          ? 'completed'
          : 'excused';
    units.push({
      from: g.from,
      to: g.to,
      attribution: Math.min(g.to, today),
      outcome,
      // An open unit is not judged yet, even if one of its parts is.
      achieved: outcome === 'open' ? 0 : g.achieved,
      required: outcome === 'open' ? 0 : g.required,
      skipped: g.skipped,
    });
  }
  return units.sort((a, b) => a.from - b.from);
}

// ── Streaks ─────────────────────────────────────────────────────────────────────────────────────

interface Runs {
  runs: StreakRun[];
}

function buildRuns(units: readonly Unit[], historyComplete: boolean): Runs {
  const runs: StreakRun[] = [];
  let cur: { start: number; end: number; length: number; truncated: boolean } | null = null;
  let seenMissed = false;
  for (const u of units) {
    if (u.outcome === 'completed') {
      cur ??= { start: u.from, end: u.to, length: 0, truncated: !historyComplete && !seenMissed };
      cur.length += 1;
      cur.end = u.to;
    } else if (u.outcome === 'missed') {
      seenMissed = true;
      if (cur) runs.push(toRun(cur, false));
      cur = null;
    }
  }
  if (cur) runs.push(toRun(cur, true));
  return { runs };
}

function toRun(
  r: { start: number; end: number; length: number; truncated: boolean },
  current: boolean,
): StreakRun {
  return {
    start: formatLocalDate(r.start),
    end: formatLocalDate(r.end),
    length: r.length,
    current,
    truncated: r.truncated,
  };
}

const NO_STREAK: StreakSummary = { length: 0, start: null, end: null, truncated: false };

const summaryOf = (run: StreakRun | undefined): StreakSummary =>
  run
    ? { length: run.length, start: run.start, end: run.end, truncated: run.truncated }
    : NO_STREAK;

// ── Summaries ───────────────────────────────────────────────────────────────────────────────────

interface Tally {
  completed: number;
  missed: number;
  skipped: number;
  open: number;
}

const emptyTally = (): Tally => ({ completed: 0, missed: 0, skipped: 0, open: 0 });

function add(t: Tally, u: Unit): void {
  t.completed += u.achieved;
  t.missed += u.required - u.achieved;
  t.skipped += u.skipped;
  if (u.outcome === 'open') t.open += 1;
}

function finish(t: Tally): CompletionSummary {
  const judged = t.completed + t.missed;
  return { ...t, rate: judged === 0 ? null : t.completed / judged };
}

function series(
  kind: PeriodKind,
  from: number,
  to: number,
  units: readonly Unit[],
  options: { weekStart: WeekStart; calendar: CalendarSystem },
): ConsistencyBucket[] {
  const buckets: { start: number; end: number; tally: Tally }[] = [];
  const index = new Map<number, number>();
  for (let day = from; day <= to;) {
    const p = periodOfDay(day, kind, options);
    index.set(p.start, buckets.length);
    buckets.push({ start: p.start, end: p.end, tally: emptyTally() });
    day = p.end + 1;
  }
  for (const u of units) {
    const i = index.get(periodOfDay(u.attribution, kind, options).start);
    if (i !== undefined) add(buckets[i]!.tally, u);
  }
  return buckets.map((b) => ({
    start: formatLocalDate(b.start),
    end: formatLocalDate(b.end),
    partial: b.start < from || b.end > to,
    ...finish(b.tally),
  }));
}

// ── Entry points ────────────────────────────────────────────────────────────────────────────────

const WINDOW_MIN = parseLocalDate(ENGINE_DATE_MIN);
const WINDOW_MAX = parseLocalDate(ENGINE_DATE_MAX);

/** The days streaks look at: `max(startsOn, today − historyMaxDays + 1)..today`, or `null`. */
function historyWindow(
  input: Pick<MetricsInput, 'startsOn' | 'today' | 'historyMaxDays'>,
): { from: number; to: number; complete: boolean } | null {
  const max = input.historyMaxDays ?? METRICS_LIMITS.historyMaxDays;
  if (!Number.isInteger(max) || max < 1) {
    throw new ScheduleInputError('INVALID_RANGE', 'historyMaxDays must be a positive integer');
  }
  const today = parseLocalDate(input.today, 'today');
  const start = parseLocalDate(input.startsOn, 'startsOn');
  const to = Math.min(today, WINDOW_MAX);
  const from = Math.max(start, today - max + 1, WINDOW_MIN);
  if (from > to) return null;
  return { from, to, complete: from <= start };
}

function parseWindow(range: MetricsInput['range']): { from: number; to: number } {
  if (range === null || typeof range !== 'object') {
    throw new ScheduleInputError('INVALID_RANGE', 'range must be { from, to }');
  }
  const from = parseLocalDate(range.from, 'range.from');
  const to = parseLocalDate(range.to, 'range.to');
  if (to < from) {
    throw new ScheduleInputError('INVALID_RANGE', 'range.to must not be before range.from');
  }
  if (from < WINDOW_MIN || to > WINDOW_MAX) {
    throw new ScheduleInputError(
      'DATE_OUT_OF_WINDOW',
      `range must lie within ${ENGINE_DATE_MIN}..${ENGINE_DATE_MAX}`,
    );
  }
  return { from, to };
}

/**
 * The inclusive local-date spans whose records {@link computeMetrics} reads for `input` (one or
 * two, chronological, never overlapping): the streak history and the window up to today, each
 * widened to the whole weeks/months of the frequency periods it touches. Callers load the
 * habit's records for these spans only — never the whole history.
 */
export function metricsRecordRanges(
  input: Omit<ScheduleInput, 'range'> & Pick<MetricsInput, 'range' | 'today' | 'historyMaxDays'>,
): { from: string; to: string }[] {
  const today = parseLocalDate(input.today, 'today');
  const window = parseWindow(input.range);
  const spans: { from: number; to: number }[] = [];
  const widen = (from: number, to: number) => {
    const r = statusRecordRange({
      ...input,
      range: { from: formatLocalDate(from), to: formatLocalDate(to) },
    });
    spans.push({ from: parseLocalDate(r.from), to: parseLocalDate(r.to) });
  };
  const history = historyWindow(input);
  if (history) widen(history.from, history.to);
  const windowTo = Math.min(window.to, today);
  if (window.from <= windowTo) widen(window.from, windowTo);
  spans.sort((a, b) => a.from - b.from);
  const merged: { from: number; to: number }[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.from <= last.to + 1) last.to = Math.max(last.to, s.to);
    else merged.push({ ...s });
  }
  return merged.map((s) => ({ from: formatLocalDate(s.from), to: formatLocalDate(s.to) }));
}

/**
 * Streaks, completion and consistency of one habit (see the module comment and
 * `docs/metrics.md`). `input.records` must contain every record of
 * {@link metricsRecordRanges}`(input)`. Throws {@link ScheduleInputError} for invalid input.
 */
export function computeMetrics(input: MetricsInput): MetricsResult {
  if (input === null || typeof input !== 'object') {
    throw new ScheduleInputError('INVALID_RANGE', 'input must be an object');
  }
  assertWeekStart(input.weekStart);
  assertCalendar(input.calendar);
  const today = parseLocalDate(input.today, 'today');
  const window = parseWindow(input.range);
  const unit: MetricsUnit = input.habitType === 'frequency' ? 'period' : 'day';

  // Streaks over the (capped) history.
  const history = historyWindow(input);
  const historyUnits = history ? unitsOf(input, history.from, history.to, today) : [];
  const { runs } = buildRuns(historyUnits, history?.complete ?? true);
  const last = runs[runs.length - 1];
  const currentStreak = summaryOf(last?.current ? last : undefined);
  let longest: StreakRun | undefined;
  for (const r of runs) if (!longest || r.length >= longest.length) longest = r;
  const streaks = runs.filter(
    (r) => parseLocalDate(r.end) >= window.from && parseLocalDate(r.start) <= window.to,
  );

  // Completion and consistency over the window, up to today.
  const windowTo = Math.min(window.to, today);
  const windowUnits =
    window.from <= windowTo
      ? unitsOf(input, window.from, windowTo, today).filter(
          (u) => u.attribution >= window.from && u.attribution <= windowTo,
        )
      : [];
  const total = emptyTally();
  for (const u of windowUnits) add(total, u);
  const options = { weekStart: input.weekStart, calendar: input.calendar };

  return {
    today: input.today,
    unit,
    from: formatLocalDate(window.from),
    to: formatLocalDate(window.to),
    history: {
      from: history ? formatLocalDate(history.from) : null,
      to: history ? formatLocalDate(history.to) : null,
      complete: history?.complete ?? true,
    },
    currentStreak,
    longestStreak: summaryOf(longest),
    streaks,
    completion: finish(total),
    weekly: series('week', window.from, window.to, windowUnits, options),
    monthly: series('month', window.from, window.to, windowUnits, options),
  };
}

// ── Series for the metric registry (P6-01, ADR-0055) ────────────────────────────────────────────
// Not part of the package's public surface: `analytics.ts` composes these so a year of periods
// costs one pass over each habit instead of one `computeMetrics` call per period.

/**
 * Completion per day, week or month of `input.range` up to today: the same units and attribution
 * as {@link computeMetrics}' `completion` (a period's unit counts on its last covered day, or
 * today while running), bucketed by day or by the user's weeks/months. Buckets are whole periods.
 */
export function completionSeries(
  input: MetricsInput,
  granularity: 'day' | 'week' | 'month',
): ConsistencyBucket[] {
  assertWeekStart(input.weekStart);
  assertCalendar(input.calendar);
  const today = parseLocalDate(input.today, 'today');
  const window = parseWindow(input.range);
  const windowTo = Math.min(window.to, today);
  if (window.from > windowTo) return [];
  const units = unitsOf(input, window.from, windowTo, today).filter(
    (u) => u.attribution >= window.from && u.attribution <= windowTo,
  );
  const options = { weekStart: input.weekStart, calendar: input.calendar };
  if (granularity !== 'day') return series(granularity, window.from, windowTo, units, options);
  const tallies = new Map<number, Tally>();
  for (let day = window.from; day <= windowTo; day += 1) tallies.set(day, emptyTally());
  for (const u of units) add(tallies.get(u.attribution)!, u);
  return [...tallies].map(([day, tally]) => ({
    start: formatLocalDate(day),
    end: formatLocalDate(day),
    partial: false,
    ...finish(tally),
  }));
}

/**
 * Current and longest streak lengths after the units attributed on or before each of `dates`
 * (judged as of the real today, like the completion counts; open units are transparent), over
 * the streak history of {@link computeMetrics}. `dates` must be ascending.
 */
export function streaksAsOf(
  input: MetricsInput,
  dates: readonly string[],
): { current: number; longest: number }[] {
  const today = parseLocalDate(input.today, 'today');
  const history = historyWindow(input);
  const units = history ? unitsOf(input, history.from, history.to, today) : [];
  units.sort((a, b) => a.attribution - b.attribution || a.from - b.from);
  const out: { current: number; longest: number }[] = [];
  let i = 0;
  let current = 0;
  let longest = 0;
  for (const date of dates) {
    const until = parseLocalDate(date, 'date');
    for (; i < units.length && units[i]!.attribution <= until; i += 1) {
      const u = units[i]!;
      if (u.outcome === 'completed') {
        current += 1;
        longest = Math.max(longest, current);
      } else if (u.outcome === 'missed') current = 0;
    }
    out.push({ current, longest });
  }
  return out;
}
