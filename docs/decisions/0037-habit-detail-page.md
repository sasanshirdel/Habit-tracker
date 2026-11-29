# ADR-0037: Habit detail page — composed reads, notes and activity endpoints, an accessible heatmap

- **Status:** Accepted (P3-09)
- **Date:** 2026-11-29

## Context

Backlog P3-09 (#39): a dedicated page per habit with a history calendar, heatmap, streaks,
completion %, notes and the related goal. PRD §3.1 "Habit History and Details" lists the elements:
description, schedule, current streak, longest streak, completion percentage, historical calendar,
heatmap, trends, notes, related goal and recent activity. The calendar must follow the user's
calendar preference (Solar Hijri / Gregorian), the heatmap must be accessible, notes must be
private to their owner.

Already in place: `GET /habits/{id}` (ADR-0032), `GET /habits/{id}/statuses` (≤ 366 days,
ADR-0031), `GET /habits/{id}/metrics` (streaks, completion, weekly/monthly series, ADR-0034),
`POST /habits/{id}/check-ins` with its refusal rules and the append-only `habit_check_ins` log
(ADR-0031), the append-only `habit_schedule_changes` audit (ADR-0030), the `habit_notes` table
(ADR-0028: optional local date, 1..5000 characters, version; already in the data export and erased
by cascade with the habit and the account), the matrix's day-status model, value editor and
create/edit dialog (ADR-0035). Goals do not exist until Phase 4 (`goalId` is always `null`).

## Decision

### 1. Route and data: compose existing reads; add only notes and activity

`/{locale}/habits/{habitId}` (inside the `(app)` group, below `AuthGate`; the server renders only
the frame — ADR-0020 — and renders the not-found page for an id that cannot be a UUID; it is
`noindex`, but the HTTP status stays 200 because Next.js 16.4 has already streamed the app shell,
the limitation noted on the catch-all page). In the browser the page
reads, all under the TanStack key `['habits', 'detail', id, …]` so any habits write refreshes it:

| Element                                | Source                                                           |
| -------------------------------------- | ---------------------------------------------------------------- |
| Header, description, schedule, dates   | `GET /habits/{id}`, categories, `GET /account/preferences`       |
| Stat tiles (window 30 / 90 / 365 days) | `GET /habits/{id}/metrics?from&to` of the window                 |
| Trends (12 weeks, 12 months)           | `GET /habits/{id}/metrics` of the last 365 days                  |
| History calendar (one month)           | `GET /habits/{id}/statuses?from&to` of the month                 |
| Heatmap (last 366 days)                | `GET /habits/{id}/statuses` of the last 366 days (the limit)     |
| Notes                                  | **new** `GET/POST /habits/{id}/notes`, `PATCH/DELETE …/{noteId}` |
| Recent activity                        | **new** `GET /habits/{id}/activity?cursor=`                      |
| Related goal                           | placeholder text until Phase 4                                   |

No aggregated "detail" endpoint: each read already exists, is bounded and cached separately (month
navigation reuses the heatmap's statuses only when the ranges match; a window change refetches only
metrics). Five to six small requests on first load were judged acceptable; an aggregate can be
added later without changing the page (owner decision #27).

"Total completions" is the completed count of the selected window (metrics are bounded to ≤ 366
days; an all-time count would need a new unbounded read).

### 2. Notes: no migration — routes over `habit_notes`

The domain model already had `habit_notes`, so no schema change was needed: it is in the data
export (`notes`) and in the account-deletion registry (cascade), and a habit purge cascades to it.
Routes (owner-scoped, a foreign habit or note answers 404 exactly like a missing one; writes need
the CSRF token):

- `GET /habits/{id}/notes?limit&cursor` — newest first, keyset `(created_at, id)`.
- `POST /habits/{id}/notes` `{ body, localDate? }` → 201. `body` uses the shared
  `habitNoteBodySchema` (NFC, CRLF → LF, trimmed, 1..5000 code points, no control or bidi-override
  characters). `localDate` (optional) must not be after the user's today (422 `DATE_IN_FUTURE`).
  At most **1000 notes per habit** (409 `CONFLICT`, `details.reason: note_limit`) — a storage bound,
  checked under the habit row lock shared with check-ins and schedule changes.
- `PATCH /habits/{id}/notes/{noteId}` `{ body?, localDate?, expectedVersion? }` — a no-op never
  conflicts; otherwise a stale `expectedVersion` → 409 `VERSION_CONFLICT`; `version` increments.
- `DELETE /habits/{id}/notes/{noteId}` → 204 (hard delete; it also leaves the activity log).
- Archived habits are read-only for notes as for check-ins (409 `HABIT_ARCHIVED`); deleted
  habits are 404.

No new error code was added (`CONFLICT` with a reason instead of a dedicated `NOTE_LIMIT`). Notes are
not logged, and the text is rendered as text (`dir="auto"`, `white-space: pre-wrap`), never HTML.

### 3. Activity: read, never stored

`GET /habits/{id}/activity?limit&cursor` merges, newest first, the habit's creation (synthetic
entry from `habits.created_at`), check-ins that **changed** a day (`habit_check_ins.changed`;
idempotent repeats are noise), schedule changes (`habit_schedule_changes`, with correction reason)
and notes (at creation, with their text). One keyset cursor `(at, id)` spans the three tables: each
is read `limit + 1` rows "before" the cursor, the union is sorted and cut (ids are UUIDv7, so the
tie-break is stable). The response is a discriminated union on `kind`. No new table or index:
check-ins are read by habit through the existing `(habit_id, local_date)` index and schedule
changes by habit, then sorted per habit — small sets per habit (a few rows per day at most). An
index on `(habit_id, created_at)` can be added if the log grows; `habit_notes` already has one.

### 4. History calendar

One month in the user's calendar (`periodContaining(date, 'month', { calendar, weekStart })` from
`@habit/habit-engine`: Solar Hijri months for `solar_hijri`, Gregorian otherwise), weeks from the
user's week start, the locale's digits; weekday headers are short names, one letter below `md`
(Persian short names are whole words). Each day shows the matrix's look (`cellLookOf`: icon,
colour, accessible name with date, status and value). Today and past tracked days open the
matrix's editors in a popover: **Done / Skip / Clear** for yes/no habits, the value editor for
amount habits; future days, untracked days and archived habits are inert (`aria-disabled`). A
calendar check-in is not optimistic (a deliberate past-day edit changes statuses, streaks and the
log): the day pulses while saving, then every habits read refreshes. Navigation stops at the
current month.

### 5. Heatmap

The last 366 days in week columns (user's week start), drawn with design tokens only:

- an ARIA `grid` (weekday rows × week columns) with **one tab stop** (today), arrow keys (Left/Right
  = a week, following the reading direction, so mirrored in RTL; Up/Down = a day; Home/End = first
  / last day), each cell named "date, status[, value]";
- **never colour alone**: completed days by intensity (four accent steps by progress), missed
  **hatched**, skipped **dashed**, paused **dotted**, unscheduled / upcoming outlined, before start /
  after end faint; a legend in words; a visually hidden summary of the year's counts;
- the scroller starts at the newest weeks (inline end), so it works at 360 px.

### 6. Trends: plain SVG with a data table

Weekly (12 weeks) and monthly (12 months) completion rate from the metrics series as an inline SVG
bar chart (no chart dependency; ADR-0001), time running in the reading direction, partial periods
lighter, periods with nothing judged drawn as a flat dash; `role="img"` with a title and
description, plus the same numbers in a `<details>` data table.

### 7. Entry points, actions and the related goal

The matrix row's name is a mouse/touch link (`tabIndex=-1`, so the grid keeps one tab stop) and the
row menu has "Open {habit}" for keyboard users; the phone card's name is a link. The header offers
Edit (the existing dialog, which now also edits the habit **description**), Archive/Restore and
Delete (back to the list). The related goal is a placeholder sentence until Phase 4 (habit ↔ goal
relationships).

## Consequences

- No migration; two new route groups (5 operations) documented in OpenAPI, with unit and
  integration tests (session, CSRF, validation, cross-user 404, archive, cap, pagination).
- The page makes several small requests; repeated visits are served from the query cache.
- The heatmap and calendar reuse the statuses engine, so the page always agrees with the matrix.

## Alternatives considered

- **An aggregated `GET /habits/{id}/detail`**: fewer requests, but duplicates bounded reads and
  couples the page's layout to one payload. Deferred (owner decision #27).
- **Storing an activity table**: duplicates the existing append-only logs; rejected.
- **A chart library**: unnecessary for two bar charts; would add a dependency.
- **A visually hidden 366-cell table for the heatmap**: very long for screen readers; the labelled
  grid plus summary was preferred.
- **Notes as a habit description only**: the PRD lists both; the description is now editable in the
  dialog and the notes are separate, dated entries.

## Open decisions (owner, ROADMAP #27)

1. Note cap 1000 per habit; notes on archived habits read-only; deleted notes are erased at once.
2. Activity shows only check-ins that changed a day, and notes by creation (edits not listed).
3. "Completions" counts the selected window, not all time.
4. Stats window choices 30 / 90 / 365 days (no calendar-year option yet).
5. Note dates use the browser's native (Gregorian) date picker, as the matrix's start date (ADR-0035).
6. No aggregated detail endpoint for now.

_Addendum (P4-03, ADR-0042):_ the related-goal placeholder is replaced by the linked goal (`HabitDetail.goal`): a link to the goal page, with a note when the goal is archived or deleted; the goal is chosen in the habit dialog.
