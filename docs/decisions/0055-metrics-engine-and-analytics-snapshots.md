# ADR-0055: Deterministic metrics engine — a pure metric registry, analytics snapshots, stale-marking triggers

- **Status:** Accepted (P6-01)
- **Date:** 2026-12-02

## Context

Backlog P6-01 (#57), the first item of Phase 6. PRD §3.7 ("Performance intelligence") lists the
dashboard metrics — overall habit completion, weekly and monthly consistency, active habits,
completed / missed / skipped occurrences, current and longest streaks, goal completion, task
completion, focus time, productivity trends — and visualisations (weekly / monthly / annual charts,
heatmaps, goal progress, focus trends, weekday comparisons). §3.18 lists an `AnalyticsSnapshot`
entity. The issue asks for a metric registry with definitions, worker jobs materialising
snapshots, recompute on corrections; acceptance "every dashboard metric has a written definition
and a test", golden dataset tests, aggregates per user only. AGENTS.md: numbers shown to users are
computed by deterministic backend code. P6-02 (#58) builds the dashboard on this.

Pure metric code already exists and must be reused, not duplicated: `computeMetrics` /
`computeStatuses` (P3-04/P3-05, ADR-0031/0034, `docs/metrics.md` §1–§6), goal progress
(P4-02, ADR-0041, in the API goals module), `reviewMetrics` (P4-09) and `focusAnalytics`
(P5-02, ADR-0050). The worker runs BullMQ job schedulers in UTC (ADR-0026).

## Decision

### 1. A pure registry in `@habit/habit-engine` (no new package)

`packages/habit-engine/src/analytics.ts`: `METRIC_REGISTRY` (definitions), `computeAnalytics(input,
ids, periods)` and `metricPeriods(granularity, from, to, { weekStart, calendar })`. The engine is
already the home of the pure metric code and the API and (later) the web app's offline mode depend
on it, so a new package would add an edge and nothing else (ARCHITECTURE §2.1). The ids, families,
granularities and value units live in `@habit/shared-types` (`ANALYTICS_METRIC_IDS`, …) so the web
app gets the vocabulary without importing the engine; the registry asserts at load time that it
lists exactly those ids in order.

Each metric has an id (`<family>.<name>`), a family (habits, goals, tasks, focus), a **version**
(bumped when the formula changes), a unit (`count`, `ratio` 0..1, `seconds`, `streak`,
`by_weekday`, `by_date`), its granularities (day / week / month), a label key
(`analytics.metrics.<family>.<camelName>`, en + fa in the web messages) and the written definition.
20 metrics:

- habits: `active`, `completed`, `missed`, `skipped`, `completion_rate` (pooled), `consistency`
  (mean of per-habit rates; week/month), `current_streak`, `longest_streak` (`{ day, period }`;
  week/month), `weekday_completion` (week/month), `heatmap` (per date; week/month);
- goals: `active`, `completed`, `progress_average`, `on_track`, `off_track`;
- tasks: `completed`, `overdue`, `on_time_rate`;
- focus: `time` (seconds), `sessions`.

The input is a typed snapshot of one user's data (habits with versions, pauses and records; goals
with entries and milestones; tasks; ended focus segments) plus today, time zone, week start and
calendar. Composition, not re-derivation: habit completion and streaks come from the units of
`computeMetrics` through two new internal functions in `metrics.ts` — `completionSeries` (the same
units and attribution bucketed by day / week / month) and `streaksAsOf` (run lengths after the
units attributed up to each date) — computed **once per habit for all periods**, which makes a year
of daily periods cost ~50 ms instead of ~6 s for 20 habits with two years of history. A test runs
every P3-05 golden case through both and checks them against `computeMetrics` (weekly, monthly,
totals, current and longest streak). Heatmap and weekday counts come from `computeStatuses`, focus
from `focusAnalytics`, goal progress from `summarizeProgress` — **moved** from the API goals module
into the engine (the goals module re-exports it unchanged), because the engine cannot import the
API. `reviewMetrics` is not reused: reviews compare a plan with what was done, which no dashboard
metric of this item measures; `tasks.overdue` is defined "as of" a period (see below), which the
review's "currently open" rule cannot express.

Edge cases decided (all in `docs/metrics.md` §7): periods are local dates of the profile zone;
weeks start on the user's week start; months follow the user's calendar (Solar Hijri months of
29–31 days); a period only exists if it starts on or before today and nothing after today counts;
no data gives zeros and `null` ratios, never invented numbers; deleted rows never count, archived
ones up to their archive date; a paused habit is still active; completion and streaks are judged
as of the real today (grace days that are over resolve to Missed); goal metrics are "as of" the
period's last counted day (entries by entry date, milestones by completion date); abandoned goals
never count (the day they were abandoned is not stored); cancelled tasks are never overdue.
**Wellbeing is not aggregated** (ADR-0053: those values never reach analytics) and journal text is
never read.

### 2. Written definitions, checked; golden datasets

`docs/metrics.md` §7 lists every metric with exactly its registry text (kept in the existing file
rather than a new `METRICS.md`, which would collide with `metrics.md` on case-insensitive file
systems); a test fails when an id is missing, out of order or worded differently. Golden datasets
(`fixtures/analytics/golden.json`) hold three users whose expected values were worked out by hand:
Gregorian + Monday weeks in UTC (skip, pause, archived habit, "3 times a week", goal corrections
and milestones, late / cancelled / archived tasks, a focus block across midnight); Asia/Tehran +
Solar Hijri months (Dey, Bahman 1404) + Saturday weeks (a focus block split at local midnight);
and an empty account. Every metric id has at least one expectation, and shuffled inputs give
byte-identical output.

### 3. `analytics_snapshots` and the nightly job

One row per user, metric, granularity and period start (unique), with `period_end`, a JSONB
`value`, `definition_version`, `computed_at` and `stale_since`; direct user FK with `ON DELETE
CASCADE`; migration `20261212090000_analytics_snapshots`. Derived data: **left out of the data
export** (the `analytics` section is empty; the privacy test's table check passes with an
`excluded` decision).

`analytics.materialise-daily` (00:10 UTC, after the purges) computes, for every non-deleted user in
batches of 100, every closed day, week and month that ended within the **last 8 local days** of
that user — closed by the user's own local today, so no per-zone schedule is needed (any UTC
instant has "yesterday" closed in every zone). 8 > the longest grace period (7), so a value is
refreshed until it settles. One user's failure is logged (ids only) and the batch goes on. There
is no backfill of older history: older periods are computed live on read (cheap, see §1).

### 4. Corrections: triggers mark, a sweep recomputes

Database triggers on `habit_occurrences`, `habit_schedule_versions`, `habit_pauses`, `habits`
(start, end, archive, delete), `tasks`, `goals`, `goal_progress_entries`, `goal_milestones` and
`focus_sessions` set `stale_since = clock_timestamp()` on every snapshot of that user whose period
ends on or after the earliest local date the write affects (instants converted with the profile
zone; an unknown zone falls back to the UTC date minus one day, never refusing the write). Every
write path — check-in edits and backfills, historical schedule corrections, imports, admin fixes —
is covered without coupling the feature modules to analytics (no module imports this one). A change
of time zone, week start or calendar deletes the user's snapshots (the periods are cut
differently).

`analytics.recompute-stale-15m` (every 15 minutes — the debounce window: corrections in between
coalesce) recomputes the stale snapshots of up to 500 users per run. Writes are compare-and-set on
`stale_since`: a correction committed while a recompute ran leaves the row stale for the next
sweep, so a correction is never lost. Both jobs are idempotent.

### 5. Read API

`GET /api/v1/analytics/definitions` and `GET /api/v1/analytics/metrics?ids&period&from&to`
(`period` day / week / month, default week; `from`/`to` together, ≤ 366 days; default the last 30
days / 12 weeks / 12 months). Closed periods come from snapshots (`source: snapshot`); the running
period and any missing, stale or older-version snapshot are computed live in the same repeatable-
read transaction (`source: live`) — a read never returns a stale number and never writes. Signed
in, own rows only, rate-limit class `default`; a metric without values at the asked granularity is
400 `VALIDATION_FAILED`. No dashboard UI (P6-02); the label keys are in the web messages (en + fa).

## Alternatives considered

- **A new `@habit/analytics` package** — a new edge for code that composes the engine's own
  functions; rejected (ARCHITECTURE §2.1, no gain).
- **Calling `computeMetrics` once per period** — simplest, but ~6 s for a year of days; replaced
  by the per-habit series of §1 (same units, verified against every P3-05 golden case).
- **Streaks "as they stood" on the period end** (re-judging with the period end as "today") —
  stable for ever, but a day that was later missed shows as an alive streak, it needs one full
  history pass per period, and it disagrees with the completion counts of the same period.
- **Hooks in the services** (check-ins, tasks, goals, focus call analytics) — couples four modules
  to this one (and would create an import cycle with the habit loaders) and misses future write
  paths; rejected for triggers.
- **Enqueue a per-user job on every correction** (BullMQ job id per user) — completed jobs keep
  their id for a day, so a dedup by id blocks later corrections; time-bucketed ids work but add a
  Redis dependency to every write; the 15-minute sweep is simpler and needs no Redis on the write
  path.
- **Write live values back on read** (a read-through cache) — would make a GET write and widen the
  race window with corrections; rejected. Backfilling history nightly — unnecessary while live
  computation is cheap.
- **Including snapshots in the export** — derived, recomputable from the exported records.
- **Wellbeing averages** — excluded by ADR-0053 (opt-in data stays out of analytics); needs an
  owner decision and its own opt-in if wanted.

## Consequences

- P6-02 reads `GET /analytics/metrics` and `GET /analytics/definitions`; new metrics are a registry
  entry, a definition line in `docs/metrics.md`, golden expectations and an id in shared-types and
  shared-validation (tests enforce all four).
- Changing a formula means bumping its `version`: old snapshots are then computed live and
  replaced by the next nightly run for recent periods (older periods stay live until a recompute).
- Every write to the watched tables runs a trigger that updates the user's snapshots ending on or
  after the affected date — normally none for today's writes, at most a few hundred rows for a
  correction far in the past.
- Snapshots exist for recent periods only (no backfill); a long read is computed live.
- Owner questions: ROADMAP decision #45.
