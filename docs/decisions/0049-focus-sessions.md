# ADR-0049: Focus sessions and the Pomodoro timer — server timestamps, never a client counter

- **Status:** Accepted (P5-01)
- **Date:** 2026-12-01

## Context

Backlog P5-01 (#51), the first Phase 5 item. PRD §3.5 "Focus management": a Pomodoro timer with
custom focus, break and long-break durations, a distraction-free mode, daily focus targets, focus
sessions with a history, sessions linked to tasks and goals, and (Phase 6) focus analytics — total
focus time, number of sessions, average duration, trends, planned versus completed. The issue's
scope: `FocusSession` and `FocusSettings` models, a timer that is robust to tab sleep (timestamps,
not intervals) and the history; acceptance: **sessions are recorded accurately even if the tab is
backgrounded**. Browsers throttle or freeze timers in background tabs and suspended devices, so a
`setInterval` that counts seconds under-records exactly when people step away. AGENTS.md: the
server is the authority and numbers shown to users come from deterministic code.

## Decision

### 1. A pure, timestamp-based state machine in `@habit/habit-engine`

`focus.ts` — no I/O, no clock: every function takes `now`.

- A **segment** is one phase of the cycle: `focus`, `short_break` or `long_break`. Its timing is
  `startedAt`, `pausedAt` (set while paused), `pausedMs` (pauses that have ended) and
  `plannedMinutes` (extensions included). States: idle (no active segment) → focus ⇄ paused →
  (completed) → short / long break ⇄ paused → (completed or skipped) → idle.
- `focusTimerView(timer, now)`: elapsed = wall time since `startedAt` − pauses (frozen while
  paused), remaining, overrun, and the natural end `startedAt + pausedMs + planned`. A clock behind
  `startedAt` (skew) reads as 0 elapsed.
- `applyFocusEvent(timer, event, now)`: `pause` (counts an interruption), `resume`, `extend`
  (+1–60 minutes, at most **240** in all), `complete`, `abandon`; anything the state does not
  allow throws `FocusTransitionError` with a code (`already_paused`, `not_paused`, `phase_over`,
  `extend_limit`, `invalid_input`).
- `settleFocusTimer(timer, now)`: a running segment past its natural end is **completed at that
  end and credited exactly its planned length — never the overrun**; a segment paused for
  **12 hours** is abandoned at its pause. Only `complete` is allowed on a segment that ran out (it
  settles the same way); only an explicit extension (before the end) credits more than the plan.
- `nextBreakKind(completedInCycle, longBreakEvery)`: a long break after every N-th completed focus
  block of a cycle (default **4**); a cycle is a local day (profile time zone) and restarts after
  each long break.
- `clockOffsetMs(serverNow, sentAt, receivedAt)` for the web countdown (symmetric round trip).
- Defaults focus **25**, short **5**, long **15** minutes; bounds focus 5–120, breaks 1–60, long
  break every 2–12, daily target 0–960 minutes (0 = none).

Unit tests with an injected clock (every transition, skew, sleep, extension, stale pause) and
seeded property tests (random event sequences with gaps up to 30 h: 0 ≤ counted ≤ plan, wall time =
counted + paused, a sleeping timer is credited exactly its plan at its natural end).

### 2. Model (migration `20261208090000_focus_sessions`, additive)

- `focus_settings` — one row per user (PK = `user_id`, cascade), the durations, `long_break_every`,
  `daily_target_minutes`, `auto_start_breaks` (default on), `sound_enabled` (default on),
  `version`; bounds as a CHECK. No row = the defaults (`version` 0 in the API).
- `focus_sessions` — one row per segment: direct `user_id` FK (cascade), `kind`, `status`
  active / completed / abandoned, optional `task_id` / `goal_id` through `(task_id, user_id)` /
  `(goal_id, user_id)` composite keys `ON DELETE SET NULL (task_id|goal_id)` (cross-user links
  impossible; a purged task or goal leaves the session in history, unlinked; `schema.prisma` says
  `SetNull`, no drift), `started_at`, `paused_at`, `paused_ms`, `ended_at`, `planned_minutes`,
  `actual_seconds` (written once, at the end), `interruptions`, `note` (≤ 500), `version`.
  CHECKs: only focus blocks link; active ⇔ no `ended_at` / `actual_seconds`; ended ⇒ not paused;
  times not before `started_at`; `0 ≤ actual_seconds ≤ planned_minutes × 60`; planned 1–240.
- **At most one active segment per user**: partial unique index `focus_sessions_one_active_key`
  (SQL only — Prisma cannot declare it; `migrate diff` stays empty), plus the per-user advisory
  lock below.
- Breaks are rows too (kind `short_break` / `long_break`), so a break survives a reload like a
  focus block; history and totals count focus blocks.
- Export section `focus` (`settings` + every session); deletion cascades from `users`.

### 3. API (`/api/v1/focus`, module `focus`)

- `GET|PUT /focus/settings` (the whole configuration; `expectedVersion`, the defaults are 0).
- `GET /focus/state` — `serverNow`, the active segment, the last ended one, the settings, today's
  focus seconds / completed / abandoned blocks against the daily target (whole percent, ≤ 100), and
  the cycle (`completedInCycle`, `nextBreakKind`).
- `POST /focus/sessions` (start now: `kind`, optional `plannedMinutes` within that kind's bounds,
  `taskId` / `goalId` / `note`) and `POST /focus/sessions/{id}/pause|resume|extend|complete|abandon`
  (optional `expectedVersion`; `complete` takes a note). Every action answers the whole state.
- `GET /focus/sessions?from&to&kind&limit&cursor` — ended segments (default focus) started in a
  local date range (default the last 30 days, at most 366), newest first, keyset cursor, with the
  range totals.
- **The client never sends a time.** Start, pause, resume and end instants are the server's
  clock; the counted time is computed by the engine from stored timestamps.
- Every read and write first **settles** the owner's active segment (lazily — **no worker job**):
  ran out → completed at its natural end; paused 12 h → abandoned. After a completed focus block,
  when `auto_start_breaks` is on, the break (short or long by the cycle) starts **at that end
  instant**, and is settled in turn if it also ran out. Writes hold a per-user advisory lock.
- Owner scoping: another user's session answers 404; a task / goal must be the owner's and not
  deleted (404) and not archived (409 `TASK_ARCHIVED` / `GOAL_ARCHIVED`). Other refusals are 409
  `CONFLICT` with `details.reason` (`session_active` + `activeId`, `session_ended`,
  `already_paused`, `not_paused`, `phase_over`, `extend_limit`) or `VERSION_CONFLICT`. Finishing a
  segment that already ran out is not an error. No new error code.
- Abandoned focus blocks stay in the history but are not counted in totals or the target.

### 4. Web (`/{locale}/focus`)

The existing **Focus** section of the navigation (P1-11, sidebar and the phone "More" sheet)
replaces its placeholder; no new nav item. The planner toolbar links to it ("Focus timer");
`?taskId=` / `?goalId=` preselect the link pickers.

- A large countdown drawn from the stored timestamps and `now + offset` (offset measured on every
  answer with `clockOffsetMs`): `requestAnimationFrame` while visible, a 1 s tick and
  `visibilitychange` only decide **when** to redraw, so a woken tab shows the right time at once.
  When a segment runs out, the page asks the server again (which settles it) — the browser never
  decides what is recorded. Reload and background lose nothing: the state comes from the server.
- Start / pause / resume / finish / skip break / +5 min / abandon; "Start short/long break" after a
  block when breaks are manual; task and goal pickers (open tasks, active goals).
- **Distraction-free mode**: a full-screen view (fixed overlay covering the navigation) with only
  the timer and its controls; Escape or "Exit" leaves; focus moves to "Exit".
- Today's focus against the target (bar + words), the history of the last 30 days with totals and
  "Show more", and a settings dialog (durations, long-break rhythm, target, automatic breaks,
  sound — a short WebAudio tone, no asset).
- The tab title shows the time left and the phase; a polite live region announces phase changes
  only (never every second). fa / en messages, Persian digits (the clock in `<bdi dir="ltr">`),
  logical CSS, 44 px targets, 360 px phones.

## Consequences

- New engine exports, two tables, ten routes, no new dependency, no worker job, no new error code.
- Focus analytics (trends, averages, planned vs completed over time) are Phase 6; the history
  totals and today's numbers here come from the same rows.
- A task's `actual_minutes` is **not** changed by focus sessions (the user still enters it).
- Owner questions are ROADMAP decision #39.
- Tests: `focus.test.ts` / `focus.property.test.ts` (engine), `modules/focus/focus.test.ts`
  (schemas), `test/focus.int.test.ts` (PostgreSQL: settle after a "sleep", pause/resume/extend,
  cycle, concurrency, links, history, CHECKs), `components/focus/focus.test.tsx` (component, en/fa),
  `e2e/browser/focus.spec.ts` (start, pause, reload, break flow, a break that runs out in a hidden
  tab with frozen timers via `page.clock`, distraction-free, fa RTL, 360 px).

## Alternatives considered

- **Count seconds in the browser and post the total** — rejected: background tabs freeze timers,
  and the client would be the authority over recorded time.
- **Credit the overrun of a block nobody stopped** — rejected: a block left running overnight would
  record hours of focus; extending is explicit instead.
- **A worker job that ends stale sessions** — rejected for now: settling lazily on every read is
  exact and needs no schedule; analytics (Phase 6) can add a sweep if they need closed rows.
- **Breaks only on the client** — rejected: a break would not survive a reload or another device.
- **A new nav item** — not needed: the Focus section already exists.
- **Adding focus time to the task's actual minutes** — later, if the owner wants it (#39).
