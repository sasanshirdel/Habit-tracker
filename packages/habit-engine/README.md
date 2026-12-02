# @habit/habit-engine

Pure, deterministic habit logic (ADR-0029, ADR-0031, ADR-0034): the **schedule engine** (backlog P3-02) —
which local dates a habit is due on, from its start/end/archive dates, schedule versions,
pauses/vacations and a date range — and the **status rules** (P3-04): what each day is and
whether a check-in may be written — and **streaks and consistency** (P3-05). No I/O, no clock, no third-party dependency (only the types
and calendar settings of `@habit/shared-types` and `@habit/localization`). Consumed through
`dist/` — run `pnpm build:packages` first.

```ts
import { computeSchedule, localDateAt, periodContaining } from '@habit/habit-engine';

const today = localDateAt(new Date(), 'Asia/Tehran'); // '2026-11-28'
const week = periodContaining(today, 'week', { weekStart: 'saturday', calendar: 'solar_hijri' });
const { days, periods } = computeSchedule({
  startsOn: '2026-01-01',
  endsOn: null,
  archivedOn: null,
  versions: [
    {
      id: 'v1',
      effectiveFrom: '2026-01-01',
      effectiveTo: null, // exclusive; null = current
      schedule: { kind: 'times_per_period', period: 'week', timesPerPeriod: 3 },
      graceDays: 0,
      weekStart: 'saturday',
      calendar: 'solar_hijri',
    },
  ],
  pauses: [{ startsOn: '2026-12-01', endsOn: '2026-12-02' }], // habit pauses + vacations
  range: { from: week.start, to: week.end },
});
// days[i].state: 'due' | 'flexible' | 'off' | 'paused' | 'inactive'
// periods[days[i].period].required: how many days of that week must count
```

- **Dates** are ISO `YYYY-MM-DD` local dates; internally integer day numbers (no `Date`, so DST
  and server zones cannot move a day). Window `2000-01-01..2099-12-31`.
- **Rules:** `daily`; `weekdays` (ISO 1 = Monday … 7 = Sunday); `monthly_days` (1..31 without
  clamping, `-1` = last day; in the version's calendar); `interval` (every N days from
  `anchorDate`, both directions); `times_per_period` (week by `weekStart` or Gregorian/Solar
  Hijri month; target prorated to active days in partial periods).
- **Solar Hijri** conversion (Borkowski's algorithm) is tested against `Intl`'s `persian`
  calendar for every day of the window.
- **Calendar settings per version:** `weekStart` and `calendar` come with each version — the
  API stores them on every schedule version (P3-03, ADR-0030), so a stored version is an engine
  version as it is and a later preference change never re-buckets history.
- **Errors:** `ScheduleInputError` with a `code`; input is never repaired.
- Tests: table-driven + seeded property tests (`src/test-support/random.ts`).

## Statuses (P3-04, ADR-0031)

```ts
import { checkInRefusal, computeStatuses, statusRecordRange } from '@habit/habit-engine';

const records = loadRecords(
  statusRecordRange({ startsOn, endsOn, archivedOn, versions, pauses, range }),
);
const { days, periods } = computeStatuses({
  habitType: 'numeric',
  startsOn,
  endsOn,
  archivedOn,
  pauses,
  range,
  versions, // schedule versions with their `target` ({ comparison: 'at_least' | 'at_most', value })
  records, // [{ localDate, value, skipped }]
  today: localDateAt(new Date(), timeZone),
});
// days[i].status: 'completed' | 'missed' | 'due' | 'skipped' | 'paused' | 'not_scheduled'
// days[i].progress: { value, target, met, partial, percent }; days[i].openUntil: last Due day
// periods[days[i].period]: frequency periods with target (after skips), completed, status
checkInRefusal('skip', date, today, scheduleDay); // null | 'DATE_IN_FUTURE' | 'DATE_NOT_TRACKED' | 'SKIP_NOT_ALLOWED'
```

- Not scheduled = inactive or `off` days; Paused = any paused day; a scheduled day is Completed
  when the value meets the version's target, Skipped when excused, Missed once
  `today > date + graceDays` (or at once when an "at most" limit is exceeded), else Due.
- Frequency habits are judged per period; skips re-prorate the period's target.
- Tests: table-driven per type and status, seeded property tests against a naive reference.

## Streaks and consistency (P3-05, ADR-0034, `docs/metrics.md`)

```ts
import { computeMetrics, metricsRecordRanges } from '@habit/habit-engine';

const habit = { habitType, startsOn, endsOn, archivedOn, versions, pauses };
const window = { from: '2026-09-01', to: '2026-11-28' };
const records = loadRecords(metricsRecordRanges({ ...habit, today, range: window })); // 1–2 spans
const m = computeMetrics({
  ...habit,
  records,
  today,
  range: window,
  weekStart: 'saturday', // the user's preferences: grid of the weekly / monthly series
  calendar: 'solar_hijri',
});
// m.unit: 'day' | 'period'; m.currentStreak / m.longestStreak: { length, start, end, truncated }
// m.streaks: runs overlapping the window; m.completion: { completed, missed, skipped, open, rate }
// m.weekly / m.monthly: the same summary per calendar week / month; m.history: { from, to, complete }
```

- Streaks count completed units (scheduled days; weeks/months for frequency habits); open (Due
  today or within grace, period in progress), skipped, paused and unscheduled days are transparent.
- Rate = `completed ÷ (completed + missed)` in occurrences; history bounded to
  `METRICS_LIMITS.historyMaxDays` (1,830) days back from today.
- Tests: golden JSON datasets (`src/test-support/fixtures/metrics/`) + seeded property tests.

## Task recurrence and reminder instants (P4-05, ADR-0044)

```ts
import { listRecurrences, nextRecurrence, toRRule, reminderInstant } from '@habit/habit-engine';

const rule = {
  frequency: 'weekly',
  interval: 1,
  weekdays: [1, 4],
  monthDays: null,
  ordinalWeekdays: null,
  month: null,
  weekStart: 'monday',
  calendar: 'gregorian',
  count: null,
  until: null,
};
listRecurrences(rule, '2026-12-07', { limit: 5 }); // [{ date: '2026-12-07', index: 0 }, …]
nextRecurrence(rule, anchor, occurrenceDate, today); // the occurrence completing this one creates
toRRule(rule); // 'FREQ=WEEKLY;BYDAY=MO,TH' (null for Solar Hijri months)
reminderInstant({ kind: 'before_due', daysBefore: 1, time: '20:00' }, '2026-12-10', 'Asia/Tehran');
```

- RRULE subset: FREQ daily/weekly/monthly/yearly, INTERVAL, BYDAY (weekly; monthly/yearly with an
  ordinal such as `2MO`, `-1FR`), BYMONTHDAY (negatives count from the end), BYMONTH (yearly),
  WKST, COUNT or UNTIL (local date). Months are Gregorian or Solar Hijri; missing days are skipped.
- Occurrences are local dates, so time zones and DST cannot move them; reminder instants use the
  zone's offset on that date (skipped wall times move forward, repeated ones take the earlier).
- Tests: unit tables + seeded property tests against a day-by-day oracle (no fast-check).

## Planner conflicts (P4-07, ADR-0045)

`planner.ts` works on local dates and minutes since local midnight (a block never crosses
midnight). `analyzePlanner({ dates, blocks, availability })` answers per-day available, planned
(durations plus buffers) and free minutes and the conflicts, sorted by date, kind and blocks:
`overlap`, `buffer_overlap`, `outside_availability`, `over_capacity` (a day; no blocks) and
`past_due` (an open task's block after its due date). Conflicts are flagged, never refused — the
API saves any well-formed block. Helpers: `assertPlannerBlock`, `reservedRange`,
`plannedMinutesOf`, `snapMinutes`, `shiftWithinDay`, `firstFreeStart`; constants
`MINUTES_PER_DAY`, `PLANNER_CONFLICT_KINDS`; `PlannerInputError`. Tests: `planner.test.ts` and
`planner.property.test.ts` (seeded, against a minute-by-minute oracle).

## Review metrics (P4-09, ADR-0047)

`reviews.ts` compares a period's planned blocks with what got done. `reviewPeriod(kind, date,
weekStart)` answers the period (`daily`: the date; `weekly`: the 7 dates from the week start).
`reviewMetrics({ period, today, blocks, tasks, availability })` answers planned minutes by kind
(buffers excluded), distinct planned tasks done by the period end with a whole-percent completion
rate (rounded down, `null` when nothing was planned), tasks completed in the period with and
without a block, estimate vs actual, open tasks overdue against the reference date (the day after
the period, or `today` if earlier), the period's planner conflicts (via `analyzePlanner`) and
per-day figures. Tasks carry `completedOn`, the local date of `completedAt` in the profile time
zone, which the caller converts. Pure, deterministic and order-independent; `ReviewInputError` on
malformed input. Constants `REVIEW_KINDS`, `REVIEW_BLOCK_KINDS`. Tests: `reviews.test.ts` and
`reviews.property.test.ts` (seeded invariants and an oracle).

## Schedule suggestions (P4-10, ADR-0048)

`suggestions.ts` proposes a day's schedule — a deterministic heuristic, never an AI, and never
applied by itself. `suggestDaySchedule({ date, today, nowMinute, availability, blocks, tasks,
historyFactor?, bufferBeforeMinutes?, bufferAfterMinutes? })` ranks the open tasks not already
planned that day (overdue, due today, "do first", due within 3 days, important, then priority,
in progress, due date, id) and places them first-fit into the free 15-minute slots of the day's
window: existing blocks stay fixed, buffers (default 0 before / 5 after) stay clear of every other
block's reserved time and inside the window, nothing starts before now on today, the day's
capacity (durations plus buffers) and the 50-block cap are never exceeded. Durations: the
estimate (times the clamped 0.5–2 `historyFactor` of recent completed tasks, see
`historyFactor()`), rounded up to 15 minutes, or 30 minutes without one. Answers the proposed
blocks with reason codes, the tasks that did not fit with a reason (`day_unavailable`,
`day_past`, `block_limit`, `too_long`, `no_room`) and totals. `checkSuggestionApply` re-checks a
confirmed (possibly edited) proposal against the current blocks with the same rules. Constants
`SUGGESTION_LIMITS`, `SUGGESTION_REASONS`, `SUGGESTION_UNFIT_REASONS`. Tests:
`suggestions.test.ts` (fixtures) and `suggestions.property.test.ts` (seeded: `analyzePlanner` on
existing + proposed shows no new overlap / buffer / outside-hours / over-capacity conflict;
deterministic and order-independent).

## Focus timer (P5-01, ADR-0049)

`focus.ts` is the Pomodoro state machine, timed by **timestamps, never by a counter**, so a tab
that slept loses nothing. A segment (`focus`, `short_break`, `long_break`) is `{ startedAt,
plannedMinutes, pausedAt, pausedMs, interruptions }`; every function takes `now`.
`focusTimerView(timer, now)` answers the phase (`running` / `paused` / `ended`), elapsed (pauses
excluded), remaining, overrun and the natural end (a clock behind `startedAt` reads 0).
`applyFocusEvent(timer, event, now)` applies `pause` / `resume` / `extend` (+1–60, ≤ 240 minutes
in all) / `complete` / `abandon`, or throws `FocusTransitionError` with a code.
`settleFocusTimer(timer, now)` ends what ran out (completed at its natural end, credited exactly
the plan — never the overrun) or was paused 12 hours (abandoned at its pause).
`nextBreakKind(completedInCycle, longBreakEvery)`, `plannedMinutesFor`, `focusTargetPercent`,
`assertFocusSettings`, `clockOffsetMs`; constants `FOCUS_KINDS`, `FOCUS_STATUSES`,
`FOCUS_LIMITS`, `FOCUS_DEFAULT_SETTINGS` (25 / 5 / 15 minutes, a long break every 4, 120-minute
target). Tests: `focus.test.ts` (injected clock) and `focus.property.test.ts` (seeded event
sequences with long sleeps).

## Focus analytics (P5-02, ADR-0050)

`focusAnalytics({ segments, from, to, timeZone, weekStart, dailyTargetMinutes, today })` turns
settled focus segments into the numbers of the analytics page: focus seconds of completed focus
blocks (breaks and abandoned time never count), completed / abandoned / started blocks, completion
%, planned vs counted seconds, average block, daily average, active days, per-day series, weekly
buckets, days on the daily target with current / longest streak, best day, seconds per local hour,
the top 5 tasks and goals, and the previous equal-length period with the change in %. A block's
counted seconds are spread over its wall-clock span, cut at local hour boundaries (a block across
midnight is split; integer shares add up exactly); block counts go to the start day. Ranges up to
366 days (`FOCUS_ANALYTICS_LIMITS`); bad input throws `FocusAnalyticsInputError`. Tests:
`focus-analytics.test.ts` (fixture with exact numbers) and `focus-analytics.property.test.ts`.

## Journal search (P5-03, ADR-0051)

`journal-search.ts` is the one Persian-aware normaliser shared by the API and the web:
`normalizeSearchText` (per code point: NFKD, combining marks dropped, Arabic ي/ى/ك/ة → Persian
ی/ک/ه, Persian / Arabic-Indic digits → ASCII, tatweel and bidi controls removed, lower case; ZWNJ
kept), `searchTokens` / `buildSearchText` (distinct index tokens; a ZWNJ word joined and by part),
`queryTokens` (query words, ZWNJ-joined), `toPrefixTsQuery` (`'a':* & 'b':*`), and
`highlightRanges` / `searchSnippet` (match ranges mapped back to the original UTF-16 offsets).
Unit tests in `journal-search.test.ts`.

## Metric registry (P6-01, ADR-0055)

`METRIC_REGISTRY` lists every dashboard metric (id, family, version, unit, granularities, label key,
written definition — the same text as `docs/metrics.md` §7). `metricPeriods(granularity, from, to,
{ weekStart, calendar })` cuts a range into whole days, weeks (from the user's week start) or months
(Gregorian or Solar Hijri), and `computeAnalytics(input, ids, periods)` computes the values from a
typed snapshot of one user's habits, goals, tasks and focus segments. It composes the engine's own
code: the units of `computeMetrics` (internal `completionSeries` / `streaksAsOf`, one pass per
habit for all periods), `computeStatuses`, `focusAnalytics` and goal progress (`summarizeProgress`,
moved here from the API in P6-01). Golden datasets: `src/test-support/fixtures/analytics/*.json`.

## Insight detectors (P6-03, ADR-0057)

`detectInsights(input)` turns the same `AnalyticsInput` into evidence-backed insights — high / low
habit completion, the overall completion trend, a weekday below a habit's other scheduled days,
task overload — using only registry metrics over whole weeks that ended before today
(`closedWeeks`). Every threshold is in `INSIGHT_RULES` (`docs/metrics.md` §9); `confidenceOf`
answers nothing below a detector's minimum and `high` only when every high threshold holds. Each
insight has a stable id (`v<INSIGHT_RULES_VERSION>:<type>:<subject>:<from>..<to>`) and message keys
with numeric parameters only. Golden tests (Asia/Tehran, Solar Hijri, Saturday weeks) and seeded
property tests: `src/insights*.test.ts`.

## Recommendation lifecycle (P6-04, ADR-0058)

`RECOMMENDATION_TRANSITIONS` is the table of allowed moves (detected → presented → accepted /
rejected → experimenting → evaluated → archived), each with the actor that may make it (the user
or the sync). `transitionRecommendation(from, {to, actor, feedback?, outcome?})` answers the move
or a typed error (`invalid_transition`, `actor_not_allowed`, `feedback_required`, …) and never
throws; `allowedTransitions` lists the moves for a state. `planRecommendationSync({insights, rows,
now})` plans one sync of detected insights against the user's stored recommendations: queued rows
whose insight disappeared are archived, open keys are skipped, rejected / archived keys wait
`cooldownDays` (28), new rows are created up to `maxRows`, and at most `maxPresented` (6) are
presented. Tests over every from × to × actor pair: `src/recommendations.test.ts`.

## Improvement experiments (P6-05, ADR-0059)

`experiments.ts`: `experimentWindows(start, days)` (the baseline is the same number of days just
before the start), `measureExperimentWindow` (one registry metric over day periods of a window:
habit completion, one weekday of a habit, tasks done on time, focus seconds per day),
`evaluateExperiment` (closed windows only; `helped` / `no_change` / `unclear` from the explicit
minimum samples of `EXPERIMENT_RULES`, inclusive thresholds), `experimentProgress`,
`experimentPhase`, `planExperimentAdvance`, `EXPERIMENT_TRANSITIONS` /
`canTransitionExperiment` and `experimentPlanFromInsight`. Golden tests: `src/experiments.test.ts`.

## Generated reviews (P6-06, ADR-0060)

`generated-reviews.ts`: `generatedReviewPeriod(date, kind, {weekStart, calendar})` (a week from
the week start or a month of the calendar), `dueGeneratedReviewPeriods` (closed periods to store,
bounded catch-up, never before the account or overlapping the latest stored one) and
`buildGeneratedReview(input, kind, period)` — achievements, consistency, challenges, goal progress
and ≤ 3 next actions as of the day after the period, from `computeAnalytics` and
`detectInsights`, ids and numbers only (`GENERATED_REVIEW_RULES`, `GENERATED_REVIEW_RULES_VERSION`).
No AI. Golden tests: `src/generated-reviews.test.ts`.
