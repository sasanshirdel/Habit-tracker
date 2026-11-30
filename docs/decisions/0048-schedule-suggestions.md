# ADR-0048: Smart schedule suggestions — a deterministic proposal, confirmed before it is applied

- **Status:** Accepted (P4-10)
- **Date:** 2026-12-01

## Context

Backlog P4-10 (#50), the last Phase 4 item. PRD §3.4 "Smart Planning": the system _may_ recommend a
daily schedule from priorities, deadlines, available time, estimated durations, existing calendar
events, preferences and historical completion behaviour; recommendations stay editable and must
not create unrealistic schedules. AGENTS.md: numbers shown to users come from deterministic code,
and nothing changes user data without confirmation. The issue's scope: a deterministic heuristic
engine; the user confirms before applying; acceptance: suggestions never overbook available time
and nothing changes without confirmation. Building blocks: the planner (ADR-0045: `planner_blocks`,
one availability window per weekday, `analyzePlanner`, buffers, ≤ 50 blocks per date), tasks
(ADR-0040: priority, due date, estimate / actual minutes), urgent / important flags (ADR-0046) and
the estimate-vs-actual comparison of reviews (ADR-0047).

## Decision

### 1. A pure engine in `@habit/habit-engine`

`suggestDaySchedule` (`suggestions.ts`) — no I/O, no clock, no randomness, **no AI provider**. Input:
the date, the user's today and the current minute (profile time zone), the availability, the
date's existing blocks (fixed, never moved), the open tasks (status, priority, due date, urgent /
important, estimate), buffers (default **0 before / 5 after**) and an optional history factor.
Output: proposed blocks in start order with reason codes and the duration's source, the ranked
tasks that did not fit with a reason (`day_unavailable`, `day_past`, `block_limit`, `too_long`,
`no_room`), and totals (available, existing planned, suggested, free after, considered, already
planned).

### 2. Ranking (first wins), stable

1. tier: overdue → due today → "do first" (urgent and important) → due within 3 days → important
   (not urgent) → the rest;
2. priority critical → high → medium → low;
3. in progress before to do;
4. earlier due date (none last);
5. task id (stable tie-break).

Each proposal carries every reason that applies (`overdue`, `due_today`, `do_first`, `due_soon`,
`important`, `high_priority`, `in_progress`), shown in words.

### 3. Placement: first fit that can never overbook

Greedy in rank order, each task at the earliest 15-minute start where its **reserved time**
(`start − bufferBefore`, `end + bufferAfter`) lies inside the day's window, after "now" on today
(rounded up to 15 minutes), and clear of every existing block's and earlier proposal's reserved
time; also the day's remaining capacity (available minus durations + buffers already planned) and
the 50-block cap must hold. Nothing on a past date or a day off. Tasks with a block on that date
are skipped. A task that cannot be placed is reported, never squeezed. Seeded property tests (400
seeds) check that `analyzePlanner` on existing + proposed blocks shows **no new** `overlap`,
`buffer_overlap`, `outside_availability` or `over_capacity` conflict, that output is deterministic
and independent of input order, and that the server re-check agrees. (`past_due` is expected when
an overdue task is scheduled — the "overdue" reason says why.)

### 4. Durations and history

The estimate rounded up to 15 minutes (at least 15); **30 minutes** without one. The history
factor is total actual ÷ total estimated minutes of the user's **last 20** completed tasks that
carry both (needs ≥ 3), clamped to **0.5–2**, and scales estimates only (the default length is
already a guess). The dialog states the factor in words.

### 5. API: a read-only GET and an all-or-none apply

- `GET /planner/suggestions?date=` — read-only, writes nothing. Considers the user's open
  (todo / in progress) **top-level** tasks, not archived or deleted, with no start date after the
  date — at most 500, earliest due first.
- `POST /planner/suggestions/apply` `{ date, blocks: [{ taskId, startMinute, endMinute,
bufferBeforeMinutes, bufferAfterMinutes }] }` (1–50, each task once, 15-minute grid — else 400) —
  the user's confirmed set, possibly edited or partial. In one transaction under the planner's
  per-date advisory lock it re-reads the plan and re-checks with `checkSuggestionApply` (the
  engine's own rules) plus: each task the user's (404), not archived (409 `TASK_ARCHIVED`), still
  open and not already planned that day. Any problem refuses the **whole set** with **409
  `SUGGESTION_CONFLICT`** (new error code, en + fa) and `details.problems` (`past`,
  `outside_availability`, `overlap`, `already_planned`, `task_not_open`, `over_capacity`,
  `block_limit`, with the block's index); nothing is created. Otherwise every block is created
  as a `task` block titled after its task. A second apply of the same set is refused
  (`already_planned`), so a double click cannot plan twice.
- No migration, no new table: suggestions are not stored.

### 6. Web: review, edit, confirm

The planner toolbar's "Suggest a schedule" opens a dialog for the selected date (the day shown;
in the week view, the selected day). Proposals are **preview blocks** — dashed outline and a
"Suggestion" label, never colour alone — each with "Why: …" in words and the duration's source.
The user unticks, re-times (start / end selects on 15-minute steps, digits in the locale) or
removes items; edits are re-checked in the browser with the same engine function, so a clash is
explained on the item and "Apply N blocks" stays disabled. Only "Apply N blocks" writes; Cancel,
Escape and closing write nothing. Tasks that did not fit are listed with their reason. A 409
shows the localized message and "Get new suggestions". Polite live region for load, untick,
re-time and remove; 44 px targets; RTL with Persian digits; the dialog scrolls on a 360 px phone.

## Alternatives considered

- **An LLM ranking** — rejected: PRD and AGENTS.md require deterministic numbers, and it would add
  a provider dependency; an AI coach can explain the proposal later (Phase 7).
- **Optimal packing (knapsack / scheduling solver)** — rejected for now: harder to explain and to
  predict; first fit in rank order is what a person would do and makes the reasons honest.
- **Apply whatever still fits, skip the rest** — rejected: the user confirmed a specific set; a
  silent partial apply would change it without confirmation.
- **Suggest a whole week** — later: the issue asks for a daily schedule.
- **Splitting long tasks into several blocks** — later: reported as `too_long` / `no_room`.

## Consequences

- New engine exports (`suggestDaySchedule`, `checkSuggestionApply`, `historyFactor`, …), two
  routes, one error code, no migration, no new dependency. Phase 4 is complete.
- Owner questions are ROADMAP decision #38.
- Tests: `suggestions.test.ts` / `suggestions.property.test.ts` (engine), `planner.test.ts`
  (schemas), `test/planner-suggestions.int.test.ts` (PostgreSQL), `components/planner/
suggestions.test.tsx` (component, en/fa), `e2e/browser/planner-suggestions.spec.ts` (en, fa,
  360 px).
