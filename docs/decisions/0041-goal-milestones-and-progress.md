# ADR-0041: Goal milestones, measurable progress and progress history

- **Status:** Accepted (P4-02)
- **Date:** 2026-12-02

## Context

Backlog P4-02 (#42). PRD §3.2 "Goal Management" lists milestones, progress tracking, historical
progress and progress visualisations. P4-01 (ADR-0039) added the goal itself with free-text
success criteria and an optional target amount and unit; it left milestones and progress out.
AGENTS.md says the system must never rewrite history silently, and that numbers shown to users
come from deterministic backend code.

P4-02 covers milestones, progress entries, the computed progress and the goal page UI. Links to
habits and tasks are P4-03. Conventions are those of goals (ADR-0039) and tasks (ADR-0040).

## Decision

### 1. Two additive tables in the `goals` module

Migration `20261202090000_goal_progress` adds the enum `goal_progress_entry_kind` and:

- `goal_milestones`: `title` (1..200), `description` (≤ 1000), optional local `target_date`,
  optional `target_amount` (`numeric(15,3)`, ≥ 0, in the goal's unit, cumulative), `done` with
  `completed_at` (set exactly while done, CHECK), `position` (0-based order).
- `goal_progress_entries`: `kind` (`record | correction | void`), `amount` (`numeric(15,3)`,
  non-zero, ± 999,999,999,999.999; null exactly for a void), local `entry_date`, `note` (≤ 500),
  `replaces_id` (null exactly for a record), `created_at`. No `updated_at`: rows never change.

Both tables have their own `user_id → users` key (the privacy test requires it) and a composite
`(goal_id, user_id) → goals(id, user_id)` key, so a child can never belong to another user's goal.
Everything cascades from the goal and the account. `schema.prisma` declares every key, so
`prisma migrate diff` is empty.

### 2. Progress history is append-only

- A trigger refuses every `UPDATE` of `goal_progress_entries`, and a `DELETE` unless it runs
  inside a referential action (`pg_trigger_depth() > 1`), that is when the goal is purged or the
  account erased. The API has no route that edits or deletes an entry.
- A mistake is fixed by appending: a **correction** replaces an earlier entry with a new amount
  (and optionally a new date, default the replaced entry's); a **void** cancels one (no amount;
  it keeps the replaced entry's date). `replaces_id` points at the earlier entry through a
  composite `(replaces_id, goal_id)` key (same goal only) and is unique, so an entry is replaced
  at most once; correcting a correction is how a value changes again. A void cannot be replaced
  (re-record instead). A second replacement of the same entry answers 409
  `PROGRESS_ENTRY_REPLACED` with `details.replacedById`.
- An entry **counts** when nothing replaced it and it is not a void. The history keeps every
  entry; the API marks each with `counts` and `replacedById`.

### 3. Progress is computed, never stored

Pure functions in `goal-progress.ts` (unit-tested):

- **Amount goals** (the goal has a target amount): current = the sum of counting entries, summed
  in integer thousandths so decimals are exact. Progress is cumulative: each entry is an amount
  added (negative = a setback), not an absolute reading. `fraction = current / target` clamped to
  0..1 (a zero target is reached by any total ≥ 0); `percent` is rounded **down**, so only a
  reached goal shows 100 %; `reached` = current ≥ target. The series is the cumulative total at
  the end of each date that has counting entries, oldest first.
- **Goals without a target amount** (outcome, process and other non-numeric goals): progress is
  the share of milestones done. With no milestones either, `measure` is `none`.
- A milestone with a target amount reports `amountReached`. Ticking it stays the user's choice:
  nothing is ticked automatically.

Progress entries need a goal with a target amount; otherwise 409 `GOAL_NOT_MEASURABLE`. If a
target is removed later, the entries stay in the history and the goal is measured by milestones.

### 4. API under `/api/v1/goals/{goalId}`

| Route                              | Purpose                                             |
| ---------------------------------- | --------------------------------------------------- |
| `GET /progress`                    | milestones, history (newest first), summary, series |
| `POST /progress-entries`           | record, correction or void (discriminated `kind`)   |
| `POST /milestones`                 | append a milestone (≤ 50 per goal)                  |
| `PUT /milestones/order`            | the full list of ids in the new order               |
| `PATCH /milestones/{milestoneId}`  | edit and/or tick off                                |
| `DELETE /milestones/{milestoneId}` | remove for good (milestones are plans, not history) |

- Every answer is the goal's whole progress view (`GoalProgress`), so a client keeps one cache
  entry per goal. At most 50 milestones and 1000 entries per goal (409 `CONFLICT`,
  `details.reason` `milestone_limit` / `progress_limit`).
- Session, CSRF on writes, rate-limit class `default`. Owner-scoped through the goal: another
  user's goal, a soft-deleted goal and a missing one all answer 404, so a deleted goal hides its
  milestones and history (they come back with undelete). A milestone or entry of another goal is
  also 404. Tested per route.
- Every write locks the goal row (`FOR UPDATE`), is refused on an archived goal
  (`GOAL_ARCHIVED`), honours an optional `expectedVersion` (the **goal's** version; 409
  `VERSION_CONFLICT`; a no-op never conflicts) and bumps the goal's version.
- Dates are local ISO dates; progress dates are never after the user's today in their profile
  time zone (422 `DATE_IN_FUTURE`, the habits code). Earlier dates, even before the goal's start,
  are allowed (back-filling).
- New error codes `GOAL_NOT_MEASURABLE` and `PROGRESS_ENTRY_REPLACED` (en + fa messages).

### 5. Export and deletion

The `goals` export section now carries `milestones` and `progressEntries` (corrections and voids
included) next to `goals`. Both tables are erased with the goal (purge) and the account (cascade).

### 6. Goal page

`/{locale}/goals/{goalId}` replaces the "coming soon" note for milestones and progress with:

- a progress summary (progress bar with `aria-valuenow`, "current of target" or "n of m
  milestones done");
- a plain-SVG cumulative line with the target as a dashed line (no chart dependency, like the
  P3-09 trends), time running in the reading direction (mirrored in RTL), and a data-table
  alternative;
- a record form (amount accepting Persian digits and a minus sign, date not after today, note);
- milestones: tick off, move up/down (the whole order is sent), add/edit in a dialog, delete with
  confirmation;
- the history, newest first, with Correct and Void (both append a new entry).

Dates use the account's calendar (Solar Hijri + Persian digits for fa), CSS is logical only,
every control is at least 44 px, and the page is checked at 360 px. Archived goals show
everything read-only.

## Consequences

- No new dependency and no new platform code.
- Corrections keep the full audit trail; the trade-off is that the history grows with every fix
  (bounded by the 1000-entry cap).
- Goal versions now move with milestone and progress writes, so a goal edit made from a stale
  page answers `VERSION_CONFLICT` after a progress write (the web app keeps the goal's version
  current from each answer).
- P4-03 links habits and tasks; a later item may derive progress from linked habits or tasks.
- Interim choices for the owner are ROADMAP decision #31.
