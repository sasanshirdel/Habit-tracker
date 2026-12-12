# Metrics: habit streaks and consistency, and the dashboard metric registry

> The **owner (admin) dashboard** business metrics — users, MRR / ARR, churn, conversion,
> payments, AI cost — are defined in [`admin-dashboard-metrics.md`](admin-dashboard-metrics.md).

Precise definitions of the streak and consistency numbers the product shows for a habit (backlog
P3-05, issue #35, [ADR-0034](decisions/0034-streaks-and-consistency-metrics.md)). They are computed
by one pure function, `computeMetrics` in `@habit/habit-engine` (`packages/habit-engine/src/metrics.ts`),
on top of the occurrence statuses of P3-04 ([ADR-0031](decisions/0031-occurrence-status-and-check-ins.md)),
and served by `GET /api/v1/habits/{habitId}/metrics`. Nothing here is stored: every number is
re-derived from the habit's schedule versions, pauses/vacations and records, as of the user's
**today** in their profile time zone. The golden datasets in
`packages/habit-engine/src/test-support/fixtures/metrics/*.json` are worked examples of every rule
below; the test suite checks the engine against them.

## 1. Building blocks

Statuses (ADR-0031) say what each day **is**: Completed, Missed, Due, Skipped, Paused or Not
scheduled. Grace days keep a scheduled day **Due** for `graceDays` days after it before it becomes
Missed; frequency habits are judged per week/month **period** (`met`, `missed`, `in_progress`,
`not_required`).

### Unit

| Habit type                                                 | Unit (`unit`) | One unit is                                                                       |
| ---------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------- |
| binary, numeric, duration, negative, custom                | `day`         | a **scheduled day** (a day the version in effect asks for)                        |
| frequency ("N times per week / month", `times_per_period`) | `period`      | a **calendar week or month** of a version (week start / calendar of that version) |

A calendar period split by a schedule change (e.g. 3/week until Wednesday, 5/week from Thursday)
is still **one** unit: its parts are judged separately by P3-04 and merged here.

### Outcome of a unit

Only units that have started on or before today exist; nothing after today is counted.

| Day status (day habits) / period status (frequency)     | Outcome     | Effect on a streak | In the rate                      |
| ------------------------------------------------------- | ----------- | ------------------ | -------------------------------- |
| Completed / `met`                                       | `completed` | extends it by 1    | completed                        |
| Missed / `missed`                                       | `missed`    | **breaks** it      | missed                           |
| Due on today or a past day within grace / `in_progress` | `open`      | transparent        | left out (`open`)                |
| Skipped / `not_required`                                | `excused`   | transparent        | left out (`skipped` counts days) |
| Paused, Not scheduled                                   | —           | transparent        | left out                         |

"Transparent" means the unit neither breaks nor extends a streak: the units on either side of it
join up as if it were not there.

A split frequency period is `missed` if any part is missed, else `open` if any part is still in
progress, else `completed` if any part is met, else `excused` (nothing was required).

Consequences of ADR-0031 that apply unchanged:

- A value recorded on a Paused or Not-scheduled day changes nothing (the status stays Paused / Not
  scheduled). For frequency habits a completion on a paused day of a period still counts toward the
  period (ADR-0031 open decision 3).
- **"At most" habits** (negative, custom `at_most`): a day counts as completed only with an
  explicit check-in within the limit; a day without a record becomes Missed once its grace days are
  over; exceeding the limit is Missed at once — even today, so it breaks the current streak
  immediately (ROADMAP #21 item 2, owner decision pending).
- Each day is judged by the target of the version in effect **on that day**; raising a target does
  not re-judge earlier days.
- Archived habits: days from the archive date on are not tracked (transparent), so the metrics of an
  archived habit are frozen as of its archive date. A habit's end date works the same way.

## 2. Streaks

- A **streak** (run) is a maximal sequence of `completed` units with no `missed` unit between them.
- Its **length** is the number of completed units — scheduled days, or periods — **not** calendar
  days. A Mon/Wed/Fri habit done for two weeks has a streak of 6.
- Its **start** is the first day of its first unit and its **end** the last day of its last unit
  (for a period: its first/last covered day, so a streak of weeks ends on a Sunday, even when the
  current week was met early on a Wednesday).
- The **current streak** is the last run if no `missed` unit follows it up to today, else 0.
  A day that is still Due (today, or a past day within its grace days) and a frequency period still
  in progress are open, so they do **not** break the current streak; a period met before its end
  extends it at once.
- The **longest streak** is the longest run; on a tie, the most recent one.
- **Historical streaks** (`streaks`): every run that overlaps the requested window, oldest first,
  each with `current` and `truncated`.

### History bound

Streaks look back at most **1,830 days (five years) from today** (`METRICS_LIMITS.historyMaxDays`):
the history is `max(habit start, today − 1829) .. today`. `history.complete` says whether it
reaches the habit's start. When it does not, a run that touches the start of the history and has
no missed unit before it is marked `truncated: true` (it may have begun earlier, so the true
length can be larger). This bounds every metrics read to at most ~1,830 + 366 days of records,
read through the `(habit_id, local_date)` unique index; see ADR-0034 for why and the alternatives.

## 3. Completion rate

Over a window `from..to` (inclusive local dates; days after today contribute nothing):

```
rate = completed ÷ (completed + missed)        (null when completed + missed = 0)
```

counted in **occurrences**:

- day habits: `completed` = Completed days, `missed` = Missed days;
- frequency habits: each judged period counts its target after skips (ADR-0031) as required
  occurrences, of which `min(done, target)` are completed; `missed` = the shortfall of missed
  periods. Over-achievement in one period does not make up for another.

Left out: open units (`open` counts them — Due days, periods in progress), skipped days
(`skipped` counts them; a skip on a frequency day re-prorates the period target, ADR-0031),
paused and unscheduled days.

**Attribution:** each unit belongs to exactly one date — a day to itself; a period to its last
covered day, or today while it is still running. A unit counts in a window (or a bucket) when its
attribution date lies inside it, so adjacent windows never count a period twice.

## 4. Weekly and monthly consistency

`weekly` and `monthly` split the window into calendar weeks (the user's **week start** preference)
and months (the user's **calendar** preference: Gregorian, or Solar Hijri months for Solar Hijri
users — e.g. Farvardin 1405 = 2026-03-21..2026-04-20). Each bucket carries the same summary as the
completion rate (`completed`, `missed`, `skipped`, `open`, `rate`) for the units attributed to it,
its calendar `start`/`end`, and `partial` when the window covers only part of it. The buckets add
up exactly to the window's totals. (Frequency periods themselves use their own version's week start
and calendar, ADR-0030; only the series grid uses the current preferences.)

A bucket with nothing judged has `rate: null` — e.g. a fully paused week, or the current week of a
frequency habit still in progress.

## 5. Worked examples

All dates 2026; 2026-01-05 is a Monday; weeks start on Monday.

1. **Daily, binary, grace 0, today 18 Jan.** Done 5–7, nothing on 8, done 9–10, skipped 11,
   recorded "not done" on 12, done 13–17, nothing yet today.
   Runs: 5–7 (3), 9–10 (2, the skip is transparent, the 0 on the 12th breaks), 13–17 (5, current —
   today is open). Current 5, longest 5. Rate 10 ÷ (10 + 2) = 0.833; skipped 1, open 1. Week of
   5 Jan: 5 completed / 1 missed; week of 12 Jan: 5 / 1, open 1.
2. **Grace days.** Daily "8 glasses", grace 2, today 10 Mar. 8 on 2–5 Mar, 5 on the 6th, 9 and 8 on
   7–8, nothing on 9–10. The 6th is Missed (6 + 2 < 10); the 9th is still Due (9 + 2 ≥ 10) and today
   is Due, so the current streak 7–8 (2) is alive. With grace 0 the 9th is Missed and the current
   streak is 0.
3. **Pause.** Daily, paused Fri 9 – Sun 11 Jan, done 5–8 and 12–14 (and a value recorded on the
   paused 10th): one streak 5–14 of length 7 — the pause neither breaks nor extends it.
4. **Mon/Wed/Fri.** Done 5, 7, 9, 12, 14, nothing on Fri 16, done 19, 21 (today): streaks 5–14 (5)
   and 19–21 (2, current). A value on Saturday 10 is ignored (Not scheduled).
5. **3 times a week, today Wed 28 Jan.** Weeks of 5 Jan: 3 done (met); 12 Jan: 2 (missed);
   19 Jan: 4 (met); 26 Jan: 1 so far (in progress). Period streaks: week 5 Jan (1), week 19 Jan (1,
   current — the running week does not break it). Rate (3 + 2 + 3) ÷ (3 + 3 + 3) = 0.889; open 1.
   If two more are done by today, the running week is met: current streak 2 (19 Jan – 1 Feb).
6. **10 times a Solar Hijri month**, today 7 Azar 1405 (2026-11-28): Mehr 10 (met), Aban 9
   (missed), Azar 3 so far (in progress). Longest 1 (Mehr), current 0, rate 19 ÷ 20 = 0.95;
   the monthly series shows Mehr, Aban and a partial Azar.
7. **Time zones.** Done 1–8 Mar, nothing on the 9th. At 2026-03-10T05:00Z it is 10 March in
   Tehran — the 9th is Missed, current streak 0 — but still 9 March in Los Angeles (just after the US
   DST change) — the 9th is today and open, current streak 8. "Today" is always the profile time
   zone's (ADR-0031).
8. **"At most 0" (negative), grace 1, today 10 Jan.** 0 on 5, 6 and 8; nothing on 7 (Missed);
   nothing on 9 (still Due); 2 on 10 (over the limit: Missed at once). Streaks 5–6 and 8, current 0,
   rate 3 ÷ 5 = 0.6.

## 6. API

`GET /api/v1/habits/{habitId}/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD` — signed in (no CSRF for a
GET), rate-limit class `default`, owner-scoped (another user's habit, a deleted one or a missing one
→ 404 `NOT_FOUND`), archived habits readable. `from` and `to` together (at most 366 days) or
neither (the last 365 days up to today); anything else → 400 `VALIDATION_FAILED`. Response
`HabitMetrics` (OpenAPI): `{ habitId, today, unit, from, to, history, currentStreak,
longestStreak, streaks, completion, weekly, monthly }`.

## 7. Metric registry (dashboard metrics)

Every number the analytics dashboard (P6-02) shows is one metric of the registry (backlog P6-01,
issue #57, [ADR-0055](decisions/0055-metrics-engine-and-analytics-snapshots.md)):
`METRIC_REGISTRY` and `computeAnalytics` in `@habit/habit-engine`
(`packages/habit-engine/src/analytics.ts`), with the ids in `@habit/shared-types`
(`ANALYTICS_METRIC_IDS`). A metric has an id (`<family>.<name>`), a family, a **version** (bumped
when its formula changes), a unit, the granularities it has values for, a label key
(`analytics.metrics.<family>.<camelName>` in the web messages, en + fa) and the definition below.
The list here is checked against the registry by a test (`analytics.test.ts`): every id must appear
with exactly this text.

Common rules:

- **Periods** are local dates of the profile time zone: a **day**, a **week** from the user's week
  start (Saturday, Sunday or Monday), or a **month** of the user's calendar (Gregorian, or Solar
  Hijri months of 29–31 days). Periods are whole: the first may start before `from` and the last
  end after `to`. Only periods that start on or before today exist, and nothing after **today**
  counts ("up to today"); a period that ends before today is **closed**.
- **Completion and streaks** are judged as of the real **today** (so grace days that are over
  resolve to Missed) over the units attributed to the period (§3 attribution). Streak metrics take
  the units attributed on or before the period's **last counted day** — its end, or today while it
  runs; a unit still open is transparent.
- **Goal metrics** (open goals, progress, on/off track) are "as of" the last counted day: only
  entries dated by then (corrections and voids among them applied) and milestones done by then.
- **Units:** `count` (whole ≥ 0), `ratio` (0..1, not a percent; `null` when nothing was judged —
  never 0 for "no data"), `seconds`, `streak` (`{ day, period }`: scheduled days of day habits and
  weeks/months of frequency habits, each `null` when no such habit counts), `by_weekday`
  (`{ "1".."7": { completed, missed, rate } }`, ISO weekdays, 1 = Monday), `by_date`
  (`{ "YYYY-MM-DD": count }` for every date of the period up to today).
- Deleted habits, goals and tasks never count; archived ones count up to their archive date.
  Wellbeing (mood, energy, stress) is **not** aggregated: ADR-0053 keeps those values out of
  analytics; journal text is never read.
- Streaks look back at most five years (§2, history bound).

### Habits

- **`habits.active`** (count; day, week, month; v1) — Habits tracked on at least one day of the period up to today: started on or before the last counted day, not ended before the period, and not archived on or before its first day. A paused habit still counts (it is not archived); deleted habits never count.
- **`habits.completed`** (count; day, week, month; v1) — Completed occurrences in the period up to today, summed over habits: scheduled days completed (day habits) and completions counted up to each target (frequency habits, attributed to the period’s last covered day), as in computeMetrics (§2–§3).
- **`habits.missed`** (count; day, week, month; v1) — Missed occurrences in the period up to today, summed over habits: required occurrences not completed once their grace days are over (frequency habits: the shortfall of a missed period). Days still open are not counted.
- **`habits.skipped`** (count; day, week, month; v1) — Skipped (excused) scheduled days in the period up to today, summed over habits. Paused and unscheduled days are not skips.
- **`habits.completion_rate`** (ratio; day, week, month; v1) — Overall habit completion: completed ÷ (completed + missed) occurrences of all habits in the period up to today (pooled, so a habit with more occurrences weighs more); null when nothing was judged. Open, skipped, paused and unscheduled days are left out.
- **`habits.consistency`** (ratio; week, month; v1) — Weekly or monthly consistency: the mean of the per-habit completion rates of the week or month (each habit with at least one judged occurrence weighs the same); null when no habit was judged.
- **`habits.current_streak`** (streak; week, month; v1) — The longest current streak among habits tracked on the period’s last counted day, counting the units attributed on or before that day as judged today (§2; a unit still open is transparent): day = scheduled days of day habits, period = weeks/months of frequency habits; each null when no habit of that kind counts.
- **`habits.longest_streak`** (streak; week, month; v1) — The longest streak reached by any habit (archived included) among the units attributed on or before the period’s last counted day, within the five-year streak history (§2); split into day and period units like habits.current_streak.
- **`habits.weekday_completion`** (by_weekday; week, month; v1) — Weekday comparison: for each ISO weekday (1 = Monday … 7 = Sunday), the Completed and Missed days of day habits in the period up to today and rate = completed ÷ (completed + missed), null without judged days. Frequency habits are left out (their unit is a period, not a day).
- **`habits.heatmap`** (by_date; week, month; v1) — Heatmap counts: for every date of the period up to today, how many habits have the status Completed on that date (any habit type; a frequency habit counts on the days it was done).

### Goals

- **`goals.active`** (count; day, week, month; v1) — Goals open on the period’s last counted day: started by then, not completed or archived by then, and not abandoned (an abandoned goal never counts, since the day it was abandoned is not stored). Deleted goals never count.
- **`goals.completed`** (count; day, week, month; v1) — Goal completion: goals whose status is completed and whose completion date (local date of completedAt) falls in the period.
- **`goals.progress_average`** (ratio; day, week, month; v1) — Mean progress (0..1, as summarizeProgress, ADR-0041) of the open goals that are measured (a target amount, or milestones), as of the period’s last counted day: entries dated on or before it (corrections and voids applied among them) and milestones done by then; null without measured open goals.
- **`goals.on_track`** (count; day, week, month; v1) — Open measured goals with a target date that are on track as of the period’s last counted day: reached, or progress ≥ elapsed share of their planned span (days from the start date to that day ÷ days from the start date to the target date, both inclusive). A goal past its target date and not reached is off track.
- **`goals.off_track`** (count; day, week, month; v1) — Open measured goals with a target date that are not on track (see goals.on_track). Goals without a target date or without a measure are neither on nor off track.

### Tasks

- **`tasks.completed`** (count; day, week, month; v1) — Task completion: tasks and subtasks (archived included, deleted not) whose status is completed and whose completion date (local date of completedAt) falls in the period.
- **`tasks.overdue`** (count; day, week, month; v1) — Tasks overdue at the period’s reference date R (the day after the period, or today when that is earlier): due before R, created before R, not completed before R, not cancelled and not archived before R.
- **`tasks.on_time_rate`** (ratio; day, week, month; v1) — Of the tasks completed in the period that have a due date, the share completed on or before it (0..1); null when none.

### Focus

- **`focus.time`** (seconds; day, week, month; v1) — Focus time: counted seconds of completed focus blocks that fall in the period up to today, spread over local hours as in focusAnalytics (ADR-0050: a block crossing midnight is split between the days). Breaks and abandoned blocks add nothing.
- **`focus.sessions`** (count; day, week, month; v1) — Completed focus blocks that started on a date of the period up to today (ADR-0050 attribution to the start day).

### Golden datasets

`packages/habit-engine/src/test-support/fixtures/analytics/golden.json` holds three users with the
expected value of every metric worked out by hand from the definitions above: Gregorian with
Monday weeks in UTC (a skip, a pause, an archived habit, a "3 times a week" habit, goal corrections
and milestones, late, cancelled and archived tasks, a focus block across midnight); Asia/Tehran
with Solar Hijri months (Dey and Bahman 1404) and Saturday weeks (a focus block across local
midnight split between the two days); and an account with no data (zeros and `null`s only).
Every metric id has at least one expectation, and shuffled inputs give identical values.

## 8. Snapshots and the analytics API

- **Snapshots** (`analytics_snapshots`) store the value of one metric for one closed period of one
  user (unique per user, metric, granularity and period start) with the definition version and the
  time it was computed. They are derived data: left out of the data export (the `analytics`
  section is empty) and erased with the account (cascade).
- **Nightly** (`analytics.materialise-daily`, 00:10 UTC): for every user, the closed days, weeks
  and months that ended within the last **8** local days are (re)computed — longer than the
  longest grace period (7 days), so a value settles before it stops being refreshed.
- **Corrections**: database triggers on check-ins, schedule versions, pauses, habits, tasks,
  goals, goal progress entries, milestones and focus sessions mark every snapshot of that user
  whose period ends on or after the earliest affected local date as stale; the sweep
  (`analytics.recompute-stale-15m`, every 15 minutes) recomputes them. A changed time zone, week
  start or calendar deletes the user's snapshots (the periods are cut differently).
- **Reads** never serve a stale snapshot, one of an older definition version, or a missing one:
  those periods, and the running period, are computed live for the read.
- `GET /api/v1/analytics/definitions` — the registry. `GET /api/v1/analytics/metrics?ids=&period=&from=&to=`
  — `ids` comma-separated (default: every metric of the granularity), `period` `day` / `week`
  (default) / `month`, `from` and `to` together (≤ 366 days; default the last 30 days / 12 weeks
  / 12 months to today); a metric without values at that granularity → 400 `VALIDATION_FAILED`.
  Signed in, own data only, rate-limit class `default`. Each period carries `start`, `end`,
  `closed`, `source` (`snapshot` / `live`), `value` and `computedAt`.
- **The dashboard** (`/{locale}/overview`, P6-02, [ADR-0056](decisions/0056-performance-dashboard.md))
  shows these values as they are for this week or this month. For a custom range it reads whole
  weeks and merges them only where that is exact: counts and seconds are summed, the completion
  and weekday rates are pooled from the summed completed / missed counts, "as of" metrics take the
  last week's value, and consistency and the on-time rate (not mergeable) are not shown.

## 9. Insight detectors (P6-03)

Rule-based, deterministic observations built on the registry above
([ADR-0057](decisions/0057-insight-detection.md); code: `detectInsights` and `INSIGHT_RULES` in
`packages/habit-engine/src/insights.ts`, rules version 1). Read through `GET /api/v1/insights`
(signed in, own data only, computed on read, nothing stored, at most 20 insights, highest
confidence first) and shown on `/{locale}/insights`.

- **Ranges** are whole weeks (the user's week start) that ended before today; the running week is
  never read. **Judged** = completed + missed occurrences (`habits.completed` +
  `habits.missed`); open, skipped, paused and unscheduled days are not data. Per-habit values are
  the registry's metrics over an input holding that one habit.
- **Confidence**: below a detector's minimum there is **no insight**; `high` needs every high
  threshold (and the medium ones); otherwise `medium` when the medium thresholds hold, else `low`.
- Per-habit detectors look at habits tracked today (not archived, not ended), at most 100.

| Type                                            | Rule                                                                                                                                                                    | Metric                      | Minimum (else nothing)                                  | Medium                  | High                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| `high_completion`                               | completed ÷ judged ≥ 0.8 over the last 4 closed weeks                                                                                                                   | `habits.completion_rate`    | 8 judged                                                | 14 judged               | 28 judged, data in all 4 weeks                 |
| `low_completion`                                | completed ÷ judged ≤ 0.4 over the last 4 closed weeks                                                                                                                   | `habits.completion_rate`    | 8 judged                                                | 14 judged               | 28 judged, data in all 4 weeks                 |
| `completion_trend_up` / `completion_trend_down` | pooled completion of all habits, last 6 closed weeks vs the 6 before, \|change\| ≥ 0.15                                                                                 | `habits.completion_rate`    | each window 10 judged and 3 weeks with data             | each 20 judged, 4 weeks | each 40 judged, 6 weeks, \|change\| ≥ 0.2      |
| `missed_weekday`                                | a weekday of a day habit with share ≤ (share of its other scheduled days − 0.3) and ≥ 3 misses, over 12 closed weeks; the largest gap wins (ties: lower ISO weekday)    | `habits.weekday_completion` | 4 judged dates of the weekday, 12 of the other weekdays | 6 of the weekday        | 10 of the weekday, 30 of the others, gap ≥ 0.4 |
| `task_overload`                                 | open (to do / in progress, not archived) tasks overdue today + due within the next 7 days ≥ 5 and ≥ 1.5 × max(1, tasks completed per week over the last 6 closed weeks) | `tasks.overdue`             | 4 weeks of task history (from the first task loaded)    | 6 tasks completed       | 12 completed, 6 weeks of history, ratio ≥ 2    |

Each insight carries its evidence (`sampleSize`, `periodsWithData`, named values and, for trends,
weekdays and overload, a comparison side), a suggested action and a success measure checked over
the following weeks:

- high completion: completion stays ≥ 80 % over the next 4 weeks;
- low completion: completion reaches the current share + 20 points (rounded up to 5) over 4 weeks;
- trend up: overall completion stays ≥ the recent share; trend down: it returns to the earlier
  share, over 4 weeks;
- missed weekday: that weekday reaches the midpoint of its share and the other days' share
  (rounded up to 5 points) over 4 weeks;
- overload: open tasks overdue or due within 7 days fall to the usual weekly completions
  (rounded up, at least 1) within 2 weeks.

Sentences are message keys with numeric parameters (`insights.types.<type>.*`); a test bans
judgment and causal words in every en and fa template. The id
`v1:<type>:<subject kind>:<subject id or ->:<from>..<to>` is stable for the same data and range.

## 10. Recommendation lifecycle (P6-04)

Insights shown to the user become **recommendations** ([ADR-0058](decisions/0058-recommendation-lifecycle.md);
state machine `RECOMMENDATION_TRANSITIONS` / `transitionRecommendation` and the sync plan
`planRecommendationSync` in `packages/habit-engine/src/recommendations.ts`; rows in the
`recommendations` table).

- **States:** `detected` (found, waiting for a slot) → `presented` (shown) → `accepted` or
  `rejected` ("not for me", with a reason) → `experimenting` → `evaluated` (with an outcome) →
  `archived` (terminal; every other state can be archived). The sync alone presents; only the
  user accepts, rejects, starts or evaluates an experiment. Any other move is refused (409
  `CONFLICT` `invalid_transition` / `actor_not_allowed`).
- **Sync** (`POST /api/v1/recommendations/sync`, once per visit to `/insights`): the insights of
  §9 for today, against the stored rows — at most **6 presented** at once (highest confidence
  first), the rest `detected`; one open recommendation per insight key; a key rejected or
  archived within **28 days** is skipped; a queued insight no longer detected is archived;
  ≤ 500 rows per user.
- **Snapshot:** a recommendation keeps the insight (evidence, numbers, range, rules version) as it
  was presented, so its numbers do not move when later weeks close. A newer reading of the same
  pattern appears only as a new recommendation after the open one is archived and its cooldown
  has passed.
- **Feedback:** reason (`not_relevant`, `already_doing`, `too_hard`, `wrong_data`, `other`) and an
  optional note ≤ 500 characters, stored with the recommendation and included in the data export.
  Feedback does not change the detectors (yet).
- Experiments (§11, P6-05) move a recommendation: starting one → `experimenting`, its evaluation →
  `evaluated` with the computed outcome, a cancel → back to `accepted` (both by the system).

## 11. Improvement experiments (P6-05)

An experiment tries one change for a set number of days and compares one measure with the days
just before ([ADR-0059](decisions/0059-improvement-experiments.md); pure code in
`packages/habit-engine/src/experiments.ts`; rows in `experiments`).

- **Windows:** the experiment runs `start … start + N − 1` (N = 7, 14, 21 or 28 days); the
  **baseline** is the N days immediately before the start. Dates are the user's local dates.
- **Measures** (the §7 registry over day periods of each window, summed):
  - `habits.completion_rate` — completed ÷ (completed + missed) occurrences of one habit, or of
    all habits pooled; data = judged occurrences;
  - `habits.weekday_completion` — the same for one habit on one ISO weekday only;
  - `tasks.on_time_rate` — of the tasks completed in the window that have a due date, the share
    done on or before it; data = those tasks;
  - `focus.time` — completed focus seconds ÷ days of the window; data = days.
    Skipped, paused, unscheduled and still-open days are not data; a frequency habit's period counts
    on its last covered day.
- **Success rule:** `at_least` X (the experiment value ≥ X) or `improve_by` X (≥ baseline + X; a
  share capped at 100 %). Values are shares (0..1) or seconds per day. Inclusive, after rounding
  shares to 4 decimals.
- **Outcome** (`EXPERIMENT_RULES`, version 1) once the window has closed (it ended before today):
  - **unclear** — the experiment window has fewer data than the minimum (5 judged occurrences;
    2 for one weekday; 3 tasks with a due date; 7 days of focus), or the rule is `improve_by` and
    the baseline has fewer;
  - **helped** — the rule is met;
  - **no_change** — the rule is not met.
- **Worked example** (Tehran, Saturday weeks): a daily habit done on 7 of the 14 baseline days
  (50 %) and 12 of the 14 experiment days (86 %), rule "at least 80 %": 14 judged ≥ 5 and 86 % ≥
  80 % → **helped**, difference +36 points. With a 10-day pause inside the window only 4 days are
  judged → **unclear**.
- **When:** a running experiment shows its value so far (provisional). An hourly job evaluates an
  experiment within an hour after its window closes on the user's local date (or on request);
  the result, sample sizes, target, difference and rules version are stored and do not change
  later.
- **Wording:** results describe the two periods ("was X during vs Y before"). A difference does
  not show why it happened — other things may have changed at the same time.

## 12. Generated reviews (P6-06)

Rule-based weekly and monthly reviews (ADR-0060), built by `buildGeneratedReview` in
`@habit/habit-engine` and stored per closed period by the hourly `reviews.generate-hourly` job.
No AI or language model; every value is a registry metric (§7), an insight (§9) or a count over
goals and tasks. Rules version 1 (`GENERATED_REVIEW_RULES`).

- **Period:** a week from the user's week start or a month of the user's calendar (Gregorian or
  Solar Hijri — e.g. Esfand 1404 = 2026-02-20 … 2026-03-20). The review is computed **as of the
  day after the period** (`asOf`), so the whole period counts.
- **When:** due at **local 00:30 of `asOf`** in the user's time zone (DST-safe); the hourly run at
  minute 40 UTC stores it. Catch-up ≤ 4 weeks and 2 months; never a period that ends before the
  account's first local day or overlaps the latest stored review of that kind.
- **Achievements:** habits with completion (completed ÷ (completed + missed) in the period)
  **≥ 80 %**; goals completed in the period; milestones reached in the period; tasks completed in
  the period (registry `tasks.completed`); focus time and completed blocks (`focus.time`,
  `focus.sessions`); current streaks at the period's end **≥ 3 days** (day habits) or **≥ 2
  periods** (frequency habits).
- **Consistency:** `habits.completion_rate` and `habits.consistency` of the period and of the
  previous period of the same kind, their difference (percentage points), completed / missed /
  skipped and the weekday table (`habits.weekday_completion`).
- **Challenges:** habits with completion **≤ 40 %**; tasks overdue at `asOf` (`tasks.overdue`
  rule); goals open at the period's end and behind their planned pace (`goals.off_track` rule); the
  weekday with at least one miss whose rate is **≥ 30 points** below the pooled rate of the other
  weekdays (largest gap; ties → lower ISO weekday).
- **Goal progress:** each goal open at the period's end — progress 0..1 (or none) and
  on track / behind pace / no target date.
- **Next actions (≤ 3):** insights first — low completion → look at that habit, missed weekday →
  plan that weekday, trend down → look over all habits, overload → look over open tasks — then
  overdue tasks, the goal furthest behind, the lowest habit; duplicates dropped; each shows whether
  it came from an insight or a review rule.
- **Empty:** no judged or skipped habit day, no open or completed goal, no milestone, no completed
  or overdue task and no focus → stored with status `empty`.
- **Worked example** (Tehran, Saturday weeks): a daily habit done on all 7 days of 2026-03-07 …
  03-13 → achievement "done on 100 % of judged days (7 of 7)", completion 100 %; the next week
  with nothing done → challenge 0 %, next action "look at the schedule of" that habit (from its
  low-completion insight). The week is stored at 2026-03-13 21:00 UTC (00:30 Saturday in Tehran).
