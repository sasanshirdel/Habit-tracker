# ADR-0057: Insight detection — pure rule-based detectors with evidence and explicit confidence thresholds, computed on read

- **Status:** Accepted (P6-03)
- **Date:** 2026-12-02

## Context

Backlog P6-03 (#59). PRD §3.7 "Intelligence Engine" asks the product to identify strong habits,
weak or inconsistent habits, improving and declining trends, recurring missed patterns and
overloaded schedules, and "Evidence-Based Insights" requires every insight to carry a
description, the relevant metric, evidence, a time range, a confidence level (low / medium /
high), a suggested action and an expected measurement of success. It forbids high-confidence
conclusions from insufficient data, moral judgments or personality labels, and presenting
correlation as causation. AGENTS.md: numbers shown to users come from deterministic backend code.

P6-01 (ADR-0055) delivered the metric registry (`computeAnalytics`, 20 metrics per day / week /
month in the user's week start and calendar); P6-02 (ADR-0056) the dashboard. The sidebar already
links `/{locale}/insights` (a placeholder). The next item, P6-04 (#60), adds the recommendation
lifecycle (detected → presented → accepted / rejected → experiment → evaluated → archived, with
feedback) on top of insights. Wellbeing data must not be used (ADR-0053); the AI coach is Phase 7.

## Decision

### 1. Pure detectors in `@habit/habit-engine`, on the registry

`detectInsights(input)` (`packages/habit-engine/src/insights.ts`) takes the same
`AnalyticsInput` as the registry and returns insights, deterministic and independent of input
order. Every number comes from `computeAnalytics`: per-habit values are the registry's
`habits.completed` / `habits.missed` / `habits.weekday_completion` over an input that holds that
one habit (so they add up to the user's totals), task numbers are `tasks.overdue` and
`tasks.completed`. Ranges are **whole weeks that ended before today** (the user's week start), so
a statement does not move during the day and the running week is never read. Thresholds live in
one frozen object, `INSIGHT_RULES` (rules version `INSIGHT_RULES_VERSION = 1`), documented in
`docs/metrics.md` §9:

| Type                                            | Rule (metric)                                                                                                                                                           | Minimum (else nothing)                                     | Medium                   | High                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------ | ----------------------------------------------------- |
| `high_completion` (PRD "strong habit")          | completed ÷ judged ≥ 80 % over the last 4 closed weeks (`habits.completion_rate`)                                                                                       | 8 judged occurrences                                       | 14 judged                | 28 judged and data in all 4 weeks                     |
| `low_completion` (PRD "weak habit")             | completed ÷ judged ≤ 40 %, same window                                                                                                                                  | 8 judged                                                   | 14 judged                | 28 judged and data in all 4 weeks                     |
| `completion_trend_up` / `completion_trend_down` | overall completion of the last 6 closed weeks vs the 6 before changed by ≥ 15 points (`habits.completion_rate`, all habits)                                             | each window: 10 judged, 3 weeks with data                  | each: 20 judged, 4 weeks | each: 40 judged, all 6 weeks, change ≥ 20 points      |
| `missed_weekday`                                | one weekday of a day habit ≥ 30 points below the habit's other scheduled days over 12 closed weeks, with ≥ 3 misses (`habits.weekday_completion`); the largest gap wins | 4 judged dates of that weekday, 12 of the others           | 6 of that weekday        | 10 of that weekday, 30 of the others, gap ≥ 40 points |
| `task_overload`                                 | open tasks overdue (`tasks.overdue` today) + due within 7 days ≥ 5 and ≥ 1.5 × max(1, tasks completed per week over the last 6 closed weeks) (`tasks.completed`)        | 4 weeks of task history (since the first task was created) | 6 tasks completed        | 12 completed, all 6 weeks of history, ratio ≥ 2       |

"Judged" = completed + missed (registry definition): open, skipped, paused and unscheduled days are
not data. Per-habit detectors look only at habits tracked today (not archived, not ended), at most
100 (oldest first); the trend counts every habit that had judged days. "Streak at risk" was left
out (optional; it would need a same-week judgment, which the closed-week rule avoids).

### 2. Confidence: nothing below the minimum, `high` only above every high threshold

`confidenceOf({ min, medium, high })` answers `null` (no insight) below a detector's minimum,
`high` only when the medium **and** high checks hold, else `medium` or `low`. Below the minimum
there is **no** insight rather than a "low" one — a low-confidence card from three data points
would still invite a conclusion. Seeded property tests (120 random Tehran accounts) check every
insight's evidence against the thresholds its confidence claims, determinism and order
independence, and that cutting the data to two weeks never yields `high` or a trend.

### 3. The insight schema, ids and wording

`Insight` (`@habit/shared-types`): `id` = `v1:<type>:<subject kind>:<subject id or ->:<from>..<to>`
(a stable fingerprint: the same data and range give the same id on every read), `key` =
`<type>:<subject kind>:<subject id or ->` (the same observation across weeks), `type`, `subject`
(`habit` with id and current name / `habits` / `tasks`), `metricId` (a registry id),
`confidence`, `range`, `evidence` (`sampleSize`, `periodsWithData`, named `values`, and a
`comparison` side for trends, weekdays and overload), `description`, `action` (with a `target`:
habit / habits / overview / tasks / planner — the web builds the link) and `successMeasure`.
Every sentence is a message key under `insights.types.<type>` with **numeric parameters only**
(counts, ratios, an ISO weekday, days, weeks); the habit's name is the card title, never part of
a sentence. Wording is neutral and descriptive ("Completed on 0 of 12 scheduled Mondays (0%),
compared with 100% on the other scheduled days"): no praise or blame, no personality labels
(types are "high / low completion", not "strong / weak"), no causal language. A web test scans
every `insights.*` template in en and fa against banned word and phrase lists (e.g. because,
cause, due to, leads to, should, must, good, bad, weak, strong, fail; چون، زیرا، باعث، به دلیل،
باید، خوب، بد، ضعیف، قوی), and the page says that insights describe patterns, not reasons.

### 4. Delivery: `GET /insights`, computed on read, nothing stored

`InsightsService` (in the `analytics` module, which already reads the registry's rows) loads the
user's data for the 12-week window with `loadAnalyticsInput` plus open tasks due within the
overload horizon, runs `detectInsights` and adds habit names — one repeatable-read transaction,
own rows only, at most 20 insights, highest confidence first. No migration, no table, no snapshot
reuse: the inputs are already bounded and the closed-week rule makes the answer stable for a week.
Persistence is left to P6-04, which can store `{ id, key, rulesVersion }` with its lifecycle
state (presented / accepted / rejected …) and feedback; the fingerprint is designed for that. No
dismiss action now (it would need storage and belongs to the lifecycle). The export is unchanged
(nothing stored). Wellbeing and journal data are never read.

### 5. Web `/{locale}/insights`

`InsightsView` replaces the placeholder: a count, the "patterns, not reasons" note, and one card
per insight — subject as heading, type, confidence badge in words (never colour alone),
description, suggested action, success measure, an action link (≥ 44 px) and "Why am I seeing
this?" (`<details>`, 44 px summary) with the range and comparison range in the account's calendar
(Solar Hijri, Persian digits in fa), the metric's name, the sample size and weeks with data, a
confidence note and a table of the numbers. Empty ("Not enough data yet", link to habits),
loading (skeletons, `aria-busy`, a status line) and error (retry) states. Logical CSS, one column
on phones and two on wide screens. Insights are not shown on `/overview` (kept cheap; can be added
later).

## Alternatives considered

- **A statistical model or an LLM** — rejected: PRD and AGENTS.md require deterministic numbers;
  an AI coach can explain insights later (Phase 7) from these same objects.
- **An `insights` table written by a worker** — deferred to P6-04: computing on read is cheap with
  the bounded window, needs no staleness handling, and avoids storing derived data before the
  lifecycle defines what must be kept.
- **"Low" confidence below the minimum** — rejected (see §2).
- **Significance tests (e.g. a binomial test per weekday)** — rejected for now: harder to explain
  in a card; explicit sample-size and gap thresholds are transparent and testable. Can replace the
  thresholds later behind the same schema (bump `rulesVersion`).
- **Free-text sentences built on the server** — rejected: not translatable, and user content
  (habit names) inside generated sentences is avoided.

## Consequences

- Thresholds and windows are product choices waiting for the owner (ROADMAP decision #47); a
  change is one edit to `INSIGHT_RULES` plus a `rulesVersion` bump (ids change with it).
- The overload rule's task history is conservative: it counts from the earliest task loaded
  (tasks completed in the window or due by today), which can be later than the account's first task.
- P6-04 builds on `id` / `key`; Phase 7 (AI coach) can explain insights using `evidence`.
