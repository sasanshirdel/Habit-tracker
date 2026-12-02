# ADR-0060: Generated weekly and monthly reviews — rule-based, stored per closed period, generated hourly in each user's time zone

- **Status:** Accepted (P6-06)
- **Date:** 2026-12-02

## Context

Backlog P6-06 (#62). PRD §3.7: generated weekly and monthly reviews built from deterministic data
— achievements, consistency, challenges, goal progress and next actions. The issue's acceptance
criterion: reviews are generated on schedule in each user's time zone (integration tests). No AI
or language model: rule-based templates only (the AI coach is Phase 7).

The inputs exist: the metric registry (`computeAnalytics`, ADR-0055) and its data loader
(`loadAnalyticsInput`), the insight detectors (`detectInsights`, ADR-0057), `periodContaining`
(weeks from the user's week start, months of the user's calendar) and `zonedInstant` (local time
→ instant, DST-safe). P4-09 (ADR-0047) already owns a `reviews` table: the user's own guided daily
/ weekly reflection, planned versus actual.

## Decision

### 1. A separate table; P4-09 untouched

Additive migration `20261215090000_generated_reviews`, one table owned by the `reviews` module:

- `user_id` (FK → `users`, cascade), `kind` TEXT CHECK `weekly` / `monthly`, `status` TEXT CHECK
  `generated` / `empty`, `period_start` / `period_end` (DATE; CHECK a week is 7 days, a month 28–31
  days), unique (`user_id`, `kind`, `period_start`).
- The settings the period was computed with: `time_zone`, `week_start`, `calendar` — a later
  change of settings never rewrites a stored review.
- `payload` JSONB (ids and numbers only), `rules_version`, `generated_at`.
- Retention: the newest **104 weekly** and **36 monthly** rows per user are kept; older ones are
  pruned when a new row is stored.
- In the data export under the `reviews` section (`generatedReviews`, with the current names).

The P4-09 `reviews` table, its API and its UI are unchanged.

### 2. Engine: `buildGeneratedReview(input, kind, period)` (pure)

In `@habit/habit-engine` (`generated-reviews.ts`). The review of a whole week or month is computed
**as of the day after the period ends** (`asOf`), so the whole period counts and overdue tasks
are read at `asOf` (the registry's `tasks.overdue` rule). Rules (`GENERATED_REVIEW_RULES`,
`GENERATED_REVIEW_RULES_VERSION = 1`):

- **Achievements:** habits with completion ≥ 0.8 (completed ÷ judged in the period); goals
  completed in the period; milestones reached in the period (per goal); tasks completed; focus
  time and sessions (registry `focus.time` / `focus.sessions`); current streaks at the period's
  end of ≥ 3 days (day habits) or ≥ 2 periods (frequency habits).
- **Consistency:** registry completion rate and consistency of the period and of the previous
  period of the same kind, their change, completed / missed / skipped and the weekday table
  (`habits.weekday_completion`).
- **Challenges:** habits with completion ≤ 0.4; tasks overdue at `asOf`; open goals behind their
  planned pace (the registry's on-track rule at the period's end); the weekday whose rate is
  ≥ 0.3 below the pooled rate of the other weekdays (needs a miss on it; largest gap wins, ties →
  lower ISO weekday).
- **Goal progress:** every goal open at the period's end with its progress (0..1 or none) and
  `on_track` / `off_track` / `no_target`.
- **Next actions (≤ 3):** insights first, in this order: `low_completion` → `review_habit`,
  `missed_weekday` → `plan_weekday`, `completion_trend_down` → `review_habits`,
  `task_overload` → `review_tasks`; then fillers: overdue tasks → `finish_overdue_tasks`, the
  furthest-behind goal → `review_goal`, the lowest habit → `review_habit`. Deduplicated by
  (type, habit, goal); each carries its source (`insight` / `rule`).
- **Empty:** no judged or skipped habit day, no open / completed goal, no milestone, no
  completed or overdue task and no focus → `status = empty` (still stored, shown as such).
- Ties are broken by value then id, so the payload is deterministic; lists hold ≤ 20 items.

### 3. Job: `reviews.generate-hourly` at minute 40

A period is **due at local 00:30 on the day after it ends** (`zonedInstant(asOf, '00:30', tz)`),
checked hourly at minute 40 UTC — every zone, including :30 / :45 offsets, gets its review within
about an hour. Per user, under a transaction-scoped advisory lock: the due periods of each kind
after the latest stored row (`dueGeneratedReviewPeriods`), at most **4 weeks and 2 months** of
catch-up, none ending before the account's first local day and none overlapping the latest stored
row of that kind (so a change of time zone, week start or calendar keeps old rows and the next
period follows the new settings). Rows are upserted on (user, kind, period start), so reruns and
overlapping runs write nothing new. Per-user failures are logged and skipped.

### 4. API: read only, owner-scoped

`GET /reviews/generated?kind=&limit=` (newest period first, 1..52, default 12) and
`GET /reviews/generated/{generatedReviewId}` (404 for anyone else's). Names of the habits, goals
and tasks the payload refers to are resolved at read time; a deleted one is `name: null`
("Deleted habit" etc. in the UI). Zod schemas in `@habit/shared-validation`; response schemas
mirror `@habit/shared-types` (type-asserted).

### 5. Web: a section on `/reviews`

Between the guided review and the history: Weekly / Monthly switch, a period picker, the five
sections with an evidence table each (`<details>`), links to habits and goals (tasks to `/tasks`),
loading, error, "no review yet" and empty-period states; en LTR, fa RTL with Persian digits and
Solar Hijri dates; logical CSS, 44 px targets; wording checked by the banned-word test.

## Consequences

- Reviews appear without any user action, in the user's own time zone; old reviews keep the
  settings they were computed with.
- Payloads are small (ids and numbers) and rename-safe; deleted items degrade to "Deleted …".
- The hourly job reads every user each hour; work per user is one indexed lookup per kind unless
  a period is due. A future optimisation could skip users whose next due instant has not come.
- Rules are versioned; a rule change bumps `rules_version` and applies to new rows only.

## Alternatives considered

- Extending the P4-09 `reviews` table — rejected: it holds the user's own answers and frozen
  planned-vs-actual metrics; mixing generated rows would change its API and UI.
- Computing reviews on read — rejected: the acceptance criterion asks for scheduled generation,
  and stored rows keep the settings they were made with.
- A language model for the text — out of scope (no AI in this phase).

Owner questions: ROADMAP decision #50.
