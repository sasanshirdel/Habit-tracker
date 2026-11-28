# ADR-0035: Weekly habit matrix — one batched week read, optimistic check-ins, a keyboard grid

- **Status:** Accepted (P3-07)
- **Date:** 2026-11-29

## Context

Backlog P3-07 (#37): the primary habit UI (PRD §3.1.1) — rows = habits, columns = weekdays,
one-tap completion, quick status, numeric/duration input, week navigation, per-habit streak and
completion %, a weekly summary; optimistic updates with rollback; a keyboard-operable grid;
filters/categories; everything in fa and en; fast with 30+ habits; historical edits only when
permitted. It is the first screen where a user can create and track habits at all.

Already decided: statuses and metrics are computed, never stored, by the pure engine
(`computeStatuses`, `computeMetrics`; ADR-0031, ADR-0034); check-ins are idempotent by a client
`operationId` and conditional by `expectedVersion` (ADR-0031); the habits/categories API with a
closed 16-colour palette (ADR-0032); TanStack Query data layer and error codes (ADR-0014); forms on
react-hook-form + the shared zod schemas (ADR-0020); Radix primitives with nonce-safe styling
(ADR-0013); logical CSS only (ADR-0004); signed-in pages hold no user data in server HTML (ADR-0020).
ROADMAP #23 item 7 left open whether the matrix needs an aggregated endpoint.

## Decision

### 1. Data loading: one batched read per week — `GET /api/v1/habits/week`

The per-habit routes would cost 2 requests per habit per week (statuses + metrics): 80+ requests
for 40 habits, and each re-reads preferences, versions and pauses. Instead `HabitWeekService`
answers `GET /habits/week?start=&categoryId=` with every active habit of the user (sort order,
optional category or `none`) and, per habit: the habit, the versions the week's days use, the seven
`HabitDayStatus` values, the record `version` of each day (for `expectedVersion`), the frequency
periods, the current and longest streak and the completion of the last **30 days**. `start` is any
date; the week is the one containing it from the user's week start, in the profile time zone and
calendar. A `summary` gives completed ÷ scheduled for the week.

- **Same numbers as the per-habit routes:** the rows are built with `computeStatuses` and
  `computeMetrics` over the same inputs; an integration test asserts row-by-row equality with
  `GET …/statuses` and `GET …/metrics`.
- **Bounded:** five queries whatever the number of habits (preferences, habits ≤ 500, versions,
  pauses/vacations, records limited to `statusRecordRange` + `metricsRecordRanges` spans per habit
  with narrow columns through the `(habit_id, local_date)` index); `truncated` says when more than
  500 active habits exist. Measured: 40 habits in a few hundred ms on the CI-shaped database
  (integration test asserts ≤ 5 SELECTs and < 5 s).
- **Security:** owner-scoped (`userId` in every `where`; another user's category id simply matches
  nothing), signed in only (global `AuthGuard`), rate-limit class `default` (300/min per user), a
  GET (no CSRF), validated with the shared `habitWeekQuerySchema`. Declared before
  `GET /habits/{habitId}` so `week` is never parsed as an id. OpenAPI components `HabitWeek`,
  `HabitWeekRow`, `HabitWeekSummary`.
- **Week summary rule:** day-based habits count every scheduled day (Completed, Missed or Due —
  skipped, paused and unscheduled days excluded; future days included, so the figure reads "how much
  of this week is done"); frequency habits count each **weekly** period ending inside the week with
  its target and completions capped at it; monthly frequency periods are left out.

### 2. Optimistic check-ins with per-cell rollback

`useCheckIn` (TanStack mutation): a tap generates one `operationId` (`crypto.randomUUID()`), the
cell shows its predicted state at once (`predictDay`: the engine's `judgeValue` against the day's
version target; Due while open — today or within grace — Missed after; paused/unscheduled keep
their status), and the API's `HabitCheckInResult.day` replaces it with the record's new version.
On an error only that cell is put back (not a whole-week snapshot, so concurrent taps on other cells
survive) and the localized `apiErrors.<CODE>` message is shown (`DATE_IN_FUTURE`,
`DATE_NOT_TRACKED`, `SKIP_NOT_ALLOWED`, `HABIT_ARCHIVED`, …); `VERSION_CONFLICT` also refetches.
Check-ins of one cell are serialised and read `expectedVersion` from the cache when sent, so a quick
set-then-clear does not conflict with itself. Transient failures are retried (≤ 2) with the same
operation id — safe because the API applies it once. Streaks, periods and the summary refresh with
one week read after the last pending check-in. Future days and days outside the habit's tracked
range are inert; the API stays the authority for which past days may change (ADR-0031/ROADMAP #21).

### 3. Keyboard and screen-reader model

The matrix is a WAI-ARIA grid (`<table role="grid">`, column headers with the full date, row
headers with the habit) with **one tab stop** (roving tabindex). Columns: 0 = the row's actions
menu, 1–7 = days. Arrow keys move by cell and follow the screen — in RTL → moves to the previous
day; Home/End go to the row's first/last column, Ctrl+Home/End to the first/last row, PageUp/Down
by five rows. Navigation keys are handled in the capture phase so a menu button does not open on
ArrowDown. Enter/Space toggle a yes/no day (`aria-pressed`) or open the value editor (a Radix
Popover: focus moves into it, Escape closes it and focus returns to the cell); `S` skips and
Delete/Backspace clears the focused day. Every cell's accessible name is "habit, full date, status,
value" (e.g. "Drink water, Saturday, November 28, 2026, In progress, 4 of 8 glasses"); statuses
differ by icon and fill as well as colour.

### 4. Display

Columns use the account's week start and calendar from the response (Solar Hijri with Persian digits
for fa accounts, Gregorian otherwise) via `Intl` at noon UTC (no zone drift). Durations show and
are typed as `h:mm` (minutes also accepted), amounts accept Persian/Arabic-Indic digits. Habit
colours are 16 new design tokens `habit-<name>` (dark: lighter, light: darker shades), used only for
marks and checked ≥ 3:1 against every surface. Desktop is the target; below it the grid scrolls
sideways inside its frame with the habit column sticky (P3-08 owns the phone design). Rows are
memoised; TanStack structural sharing keeps untouched rows' objects, so a tap re-renders one row.

### 5. Create / edit dialog

Minimum for the journey: name, type (six, fixed after creation), target (at least / at most per
type; `h:mm` for durations) and unit, schedule (every day, chosen weekdays, every N days, N times per
week/month — monthly-day rules are kept as stored but not editable yet), start date (native date
input; the chosen date is echoed in the user's calendar), category (inline creation), colour, icon
(16 tokens mapped to Lucide icons), grace days. The form builds the `POST /habits` body and
validates it with the shared `habitCreateSchema` through a resolver that maps issue paths to fields;
API field errors land on the same fields. Editing sends changed metadata with `PATCH` (habit
`expectedVersion`) and, when rules changed, a schedule change from today (`expectedHabitVersion`).
Archive and delete (confirmed) are in each row's menu; archived habits are listed with Restore.

### 6. New UI primitive, no new dependency

`Popover` in `@habit/ui` (Radix Popover from the existing `radix-ui` 1.8.1). The web app now
depends on the workspace package `@habit/habit-engine` (already allowed by the architecture rules)
for date arithmetic, week periods and `judgeValue`.

## Alternatives considered

- **Per-habit requests (statuses + metrics):** no API change, but 2N requests per week view
  (80+ for 40 habits) and repeated reads; rejected for the 30+ habit acceptance criterion.
- **A statuses-only batch, metrics per row on demand:** fewer bytes, but the streak and % columns
  are always visible; rejected.
- **Client-side computation with the engine from raw records:** possible later (offline, Phase 8),
  but it would ship history to the browser and duplicate authority; the server stays authoritative.
- **Whole-week snapshot rollback:** simpler, but a failed tap would undo other successful taps
  made meanwhile.
- **Native `<input type="number">`:** rejects Persian digits and localized separators; a text input
  with `inputMode` and in-repo parsing instead.
- **A Solar Hijri date picker:** a large component on its own; the native picker plus the echoed
  Solar Hijri date is interim (see open decisions).

## Open decisions (interim choices, reversible; for the owner — ROADMAP #25)

1. The per-habit % is the completion rate of the **last 30 days** (rolling, not the shown week).
2. The week summary counts future scheduled days of the week (progress through the week) and leaves
   monthly frequency periods out.
3. Navigation stops at the current week (no future weeks).
4. Start date uses the browser's native (Gregorian) date picker, with the Solar Hijri date echoed
   below it for fa accounts.
5. Deleting asks for confirmation; deleted habits can be restored only through the API for now
   (`POST /habits/{id}/undelete`, 30 days) — no "recently deleted" screen yet.
6. The 16 habit colour shades (`habit-*` tokens) and the 16 icons offered.
7. At most 500 active habits per matrix read (`truncated` beyond).

## Consequences

- One request renders the whole week; a tap is one POST plus one background week read.
- The week endpoint is the matrix's contract: changing what the matrix shows changes
  `HabitWeek` (shared type, OpenAPI, integration tests).
- P3-08 (mobile) can reuse the data layer, the cell and the editor and replace only the layout;
  P3-09 (habit detail) keeps using the per-habit statuses and metrics routes.
