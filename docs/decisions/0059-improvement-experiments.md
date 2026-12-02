# ADR-0059: Improvement experiments — a stored experiment, a pure deterministic evaluation against the days before, an hourly job on each user's local date

- **Status:** Accepted (P6-05)
- **Date:** 2026-12-02

## Context

Backlog P6-05 (#61). PRD §3.7 "Improvement experiments": let users test a behavioural change;
each experiment has a hypothesis, a baseline, the proposed change, a start and end date, a success
metric, results and a conclusion. The issue's acceptance criterion: experiments evaluate against
the baseline correctly (unit tests).

P6-01 (ADR-0055) gives a pure metric registry (`computeAnalytics`); P6-03 (ADR-0057) insights
with a success measure (e.g. "completion stays at 80 % or higher over the next 4 weeks"); P6-04
(ADR-0058) the recommendation lifecycle, whose `accepted → experimenting → evaluated` edges and
`outcome` (`helped` / `no_change` / `unclear`) were left for this item. The next item, P6-06
(#62, weekly / monthly reviews), is out of scope.

## Decision

### 1. Model: an `experiments` table, linked to a recommendation or standalone

Additive migration `20261214090000_experiments`, one table owned by the `recommendations` module
(it moves recommendations and shares their per-user advisory lock):

- `user_id` (FK → `users`, cascade) and an optional `recommendation_id` (FK → `recommendations`,
  `ON DELETE SET NULL`, in `schema.prisma` and SQL). **Standalone experiments are allowed** in the
  API (no recommendation); the web starts them from an accepted recommendation only.
- `hypothesis` and `change` (1..500 characters), `conclusion` (1..1000, optional).
- One metric of the registry with its subject (CHECK): `habits.completion_rate` for one habit
  (`subject_kind = habit`, `subject_id` without FK — the habit may be deleted) or all habits
  (`habits`); `habits.weekday_completion` for one habit on one ISO `weekday`;
  `tasks.on_time_rate` (`tasks`); `focus.time` (`focus`, seconds per day).
- Windows (CHECK): `start_date`, `duration_days` ∈ {7, 14, 21, 28}, `end_date = start + duration −
1`; the **baseline is always the same number of days immediately before the start**
  (`baseline_start = start − duration`, `baseline_end = start − 1`). No custom baseline (interim).
- Success rule `rule_kind` `at_least` (value ≥ `rule_value`) or `improve_by` (value ≥ baseline +
  `rule_value`, a share capped at 100 %), in the metric's unit (share 0..1; seconds per day).
- `status` `planned` / `running` / `completed` / `cancelled` (CHECK: completed ⇔ outcome,
  `evaluated_at`, `rules_version` and `evaluation` set; cancelled ⇔ `cancelled_at`; running ⇒
  `started_at`); the stored results — `baseline_value` / `baseline_samples`, `result_value` /
  `result_samples`, `target_value`, `delta`, `outcome`, the whole `evaluation` (JSONB) and
  `rules_version`; `version` for optimistic concurrency.
- Indexes: the list `(user_id, created_at DESC, id DESC)`, the job `(status, user_id)`,
  `(recommendation_id)`, and the partial unique `experiments_one_per_recommendation` (one
  experiment that is not cancelled per recommendation; SQL only).
- Caps (`EXPERIMENT_LIMITS`): 200 rows per user; **3 planned + running at once** (409 `CONFLICT`
  `active_limit`); start date at most 90 days before the user's today (a change already under way)
  and 30 after it (`start_out_of_range`).
- **Included in the data export** (section `recommendations`, key `experiments`); account
  deletion cascades.

### 2. Pure, deterministic evaluation in `@habit/habit-engine`

`packages/habit-engine/src/experiments.ts` (no I/O, no clock):

- `measureExperimentWindow(input, spec, range)` measures one window with the registry over **day
  periods**, summed: habits — `habits.completed` + `habits.missed` of the one habit (or all), only
  the chosen weekday for `habits.weekday_completion`; tasks — the registry definition of
  `tasks.on_time_rate` over the whole window; focus — `focus.time` per day, averaged. The same
  attribution as every analytics read: skipped, paused, unscheduled and still-open days are not
  data; a frequency habit's period counts on its last covered day (with Saturday weeks in a
  Tehran / Solar Hijri account).
- `evaluateExperiment(input, spec)` (window closed, i.e. ending before today): baseline and result,
  `target`, `delta`, and the outcome from the explicit thresholds `EXPERIMENT_RULES`
  (`EXPERIMENT_RULES_VERSION` 1): minimum samples per window — 5 judged occurrences
  (completion), 2 (one weekday), 3 tasks with a due date (on-time share), 7 days (focus).
  **`unclear`** when the experiment window — or, for `improve_by`, the baseline — has fewer;
  else **`helped`** when the rule is met, **`no_change`** when not. Comparisons are **inclusive**
  after rounding shares to 4 decimals (exactly at the threshold counts as met).
- `experimentProgress` (day X of N and the value so far, provisional), `experimentPhase`
  (`planned` / `running` / `awaiting_evaluation` / `completed` / `cancelled`, from the stored state
  and today), `planExperimentAdvance` (which rows start / are evaluated today), the small state
  machine `EXPERIMENT_TRANSITIONS` (planned → running | completed by the system; planned / running
  → cancelled by the user; running → completed by the system) and `experimentPlanFromInsight`
  (metric, subject, rule and length from an insight's success measure).

Golden unit tests: Tehran / Solar Hijri with Saturday weeks, a frequency habit, a pause inside the
window, skips, an empty window (deleted habit), boundary dates (the day before the start is
baseline; the window closes only after its last day), exactly at the threshold for both rules, a
capped target, the weekday metric, tasks, focus across midnight.

Wording is descriptive: "Completion was 86 % during the experiment, compared with 50 % before",
with the note that a difference between the two periods does not show why it happened. The
messages live under `insights.experiments`, so the P6-03 banned-word test covers them.

### 3. Lifecycle and the job

- **Create** (`POST /experiments`): from an accepted recommendation of the caller the
  recommendation moves `accepted → experimenting` (user) in the same transaction. Start ≤ today →
  `running`, else `planned`; a window that has **already closed** (a past start) is evaluated at
  once (`completed`).
- **Evaluation:** an **hourly** worker job `experiments.advance` (schedule
  `experiments.advance-hourly`, `20 * * * *` UTC; ADR-0026 addendum) goes over the users with
  planned or running experiments and, on each user's **local date**, starts planned ones whose
  start has come and evaluates those whose window has closed. Hourly rather than nightly so a
  window is evaluated within an hour of its user's midnight in every time zone; the query only
  touches users with open experiments. Idempotent (a moved row is not moved again), per-user
  failures are logged and skipped. `POST /experiments/{id}/evaluate` does the same on demand (409
  `window_open` before the window has closed).
- On completion the recommendation moves `experimenting → evaluated` with the **computed
  outcome** — a new **system** edge (the user edge stays for a manual outcome). On **cancel** it
  moves back `experimenting → accepted` — a new **system-only** edge, so a new experiment can be
  started. If the user archived the recommendation meanwhile, it stays archived.
- **GETs never write:** the phase (`running`, `awaiting_evaluation`) and the value so far are
  computed on read.
- **Early end:** not offered — cancel stops an experiment without results (no partial
  evaluation, which would mostly be `unclear`).

### 4. API (`/api/v1/experiments`, per user only)

`GET /experiments?status&limit&cursor` (newest first; `counts`, the user's `today` and
`calendar`), `POST /experiments`, `GET /experiments/{id}`, `PATCH /experiments/{id}`
(`expectedVersion`; hypothesis, change and conclusion any time but after a cancel; start date,
duration and rule only while planned → 409 `not_planned`; a rule that does not fit the stored
metric → 400 `VALIDATION_FAILED`), `POST /experiments/{id}/cancel`, `POST
/experiments/{id}/evaluate`. 404 for another user's experiment or recommendation; 409
`VERSION_CONFLICT`; 409 `CONFLICT` with `details.reason` (`invalid_transition`, `not_planned`,
`window_open`, `recommendation_not_accepted`, `subject_not_found`, `start_out_of_range`,
`active_limit`, `row_limit`). Zod rules in `@habit/shared-validation` (`experiments.ts`); OpenAPI
tag `Experiments`, components `Experiment`, `ExperimentList`, `ExperimentNotFoundError`,
`ExperimentConflictError`. No new error code.

### 5. Web: an Experiments tab on `/{locale}/insights`

No new route or nav item: a fourth tab **Experiments** next to Active / Accepted / Archived (two
rows of two tabs on phones). On an accepted recommendation **Start experiment** opens a dialog —
the hypothesis prefilled from the insight's suggested action, "What will you change?", the length
(7 / 14 / 21 / 28 days, default from the success measure), the measure and success rule shown —
and starts today. The tab lists experiment cards: planned (start date), running (day X of N, a
progress bar, the value so far marked provisional), results pending (with "Show results now"),
completed (an outcome badge, a before / during bar comparison with an accessible label and a
table — value, data points, dates, target / difference — the "does not show why" note and a
conclusion editor), cancelled; **Cancel experiment** asks for confirmation. Empty, loading and
error states; fa RTL with Persian digits and Solar Hijri dates; 360 px phone, tablet, desktop;
44 px targets; logical CSS.

## Alternatives considered

- **Columns on `recommendations`** — no standalone experiments, and a recommendation could only
  ever have one experiment (a cancel would erase it).
- **Evaluate on read only** — a GET that writes, or results that are never stored; rejected for the
  job plus an explicit POST.
- **A nightly job at a fixed UTC time** — a window closing at a user's midnight would wait up to a
  day in some zones; the hourly run costs one indexed query when nobody has an open experiment.
- **Statistical tests** (significance, confidence intervals) — weeks of personal data are too few
  for them to mean much; explicit minimum samples are transparent and deterministic.
- **A custom baseline window** — more choice, but two windows of the same length next to each
  other keep the comparison fair; left for later.

## Consequences

- Experiments read the same rows as every analytics read (habits, goals, tasks, focus — never
  journal or wellbeing). Values are stored once evaluated, so later corrections do not change a
  completed experiment (`rules_version` records the rules used).
- The recommendation state machine gains two system edges (addendum to ADR-0058); the transition tests cover them.
- Owner questions: ROADMAP decision #49. All interim and reversible (additive migration; rollback
  = drop the table and the schedule before real data depends on them).
