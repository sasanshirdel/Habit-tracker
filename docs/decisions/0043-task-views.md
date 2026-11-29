# ADR-0043: Task views — list, calendar, kanban

- **Status:** Accepted (P4-06)
- **Date:** 2026-11-30

## Context

Backlog P4-06 (#46). PRD §3.3 names three task views — **List**, **Calendar** and **Kanban** — and
asks for search and filtering. The tasks API exists since P4-04 (ADR-0040): `GET /tasks` with
filters (state, status, priority, category, tag, parent, goal, due range, title search `q`) and
sorts (priority, due date, newest), capped at 500 with a `truncated` flag; `PATCH /tasks/{id}` with
`expectedVersion`; archive / restore / delete / undelete; checklist routes; `/task-tags`. Goal links
(P4-03, ADR-0042) added `goalId` on top-level tasks. The issue asks for drag-and-drop that is
accessible and adds no dependency, a create/edit dialog with every field, and a phone layout.

## Decision

### 1. One route, three views, the view in the URL

`/{locale}/tasks` (already in the sidebar and the phone bottom bar since P1-11) renders
`components/tasks/tasks-view.tsx`. A segmented control switches between **List**, **Calendar** and
**Board**; the choice is `?view=list|calendar|board` (`list` is the bare path), written with
`router.replace` so the back button is not filled with view switches, and read with
`useSearchParams` (the page wraps the view in `Suspense`). All three views show the same filtered,
sorted query. Filters and search are screen state, not URL state (only the view was asked for; a
shareable filter URL can come later without breaking links).

The views show **top-level tasks only** (`parentId=none`): subtasks are managed in their parent's
dialog and counted on its card (`n/m subtasks`), so a subtask never shows up as a second card in
another column.

### 2. Calendar = an agenda by due date

The calendar view is an agenda: open tasks past their due date first ("Overdue"), then one section
per due date in date order (headed in the user's calendar — Solar Hijri with Persian digits in fa —
with "Today" marked), then "No due date". Completed and cancelled tasks are never overdue. An
agenda rather than a month grid: it reads the same at 360 px and to a screen reader, the due-range
filter chooses the period, and time-blocking on a calendar grid is the planner's job (P4-07).

### 3. Kanban by status, no manual order within a column

Four columns, todo / in progress / completed / cancelled, laid out with a CSS grid, so in fa they
flow right to left with no extra code. Within a column cards keep the chosen sort (priority, due
date or newest). **Manual ordering inside a column is not offered**: it would need a stored
position per task (a migration and a reorder endpoint) for little gain over sorting by priority or
due date. Recorded for the owner (ROADMAP decision #33).

Moving a card changes only its status:

- **Pointer** — the card's grip handle uses native pointer events with pointer capture (as the
  P3-08 week swipe does; no library). Past a 6 px threshold the card follows the pointer
  (`transform`), the column under the pointer (`document.elementsFromPoint`) is highlighted, and
  releasing over another column moves it. `touch-action: none` only on the handle.
- **Keyboard** — the handle is a button described by an instructions text: Space/Enter picks the
  card up, the arrow keys choose the column (**mirrored in RTL**: in fa ArrowLeft moves to the next
  status; Up/Down, Home/End also work), Space/Enter drops, Escape or leaving the handle cancels.
  Every step is announced in a polite live region; after a drop focus returns to the card's handle
  in its new column.
- **Touch / everyone** — each card's actions menu starts with "Move to…" and the other statuses.

Archived and deleted lists are read-only on the board (no handles). The list rows' checkbox
(complete / reopen) uses the same move.

### 4. Optimistic moves with rollback

`useMoveTask` cancels in-flight list queries, writes the new status into every cached list, and
sends `PATCH /tasks/{id} {status, expectedVersion}`. On any error the snapshot is restored; a
`409 VERSION_CONFLICT` gets its own toast ("changed elsewhere, the move was undone"). Every
outcome invalidates the task queries (and goal links, whose counts include tasks).

### 5. Filters, search, sort

State (active / archived / recently deleted), sort, a title search debounced by 300 ms (sent as
`q`, ≤ 100 characters), and behind a "Filters" disclosure (count badge): status, priority,
category (or uncategorised), tag, goal (or none) and a due-date range (a reversed range is swapped
before it is sent). A filtered empty result offers "Clear filters". The API's 500 cap shows a
notice when `truncated`.

### 6. Create / edit dialog

react-hook-form with the shared `taskCreateSchema` as resolver (as the goal and habit dialogs):
title, notes, status, priority, start and due dates (native Gregorian date inputs; the chosen date
is shown underneath in the user's calendar, Solar Hijri in fa), estimated and actual minutes
(Persian digits accepted), category, goal (top-level tasks only; an archived linked goal stays
selectable), tags as chips (type + Enter; known tags suggested through a `datalist`; a new name
creates the tag, as the API does), a checklist and subtasks. Editing sends only changed fields with
the version last seen; API field errors land on their fields.

- **Checklist**: for a new task it is part of the form and sent with `POST /tasks`; for an existing
  task each add / tick / reorder (up/down buttons) / delete saves at once through the checklist
  routes, and the dialog keeps the task the API answered so the form's later save carries the new
  version. Ticks show before the answer.
- **Subtasks** (one level): in the edit dialog of a top-level task — add by title, tick done,
  delete. A new task is saved first ("save first, then add subtasks").

### 7. Phone (360 px)

Below `md` the board shows **one column at a time behind four tabs** (with counts) instead of
stacked columns: stacking four columns makes the "done" column a long scroll away, while tabs keep
each column one tap away and mirror the desktop order. Arrow keys move between tabs. The drag handle
is hidden on phones (moves use "Move to…"); the dialog is full-screen with every control ≥ 44 px
(checkbox targets are their 44 px labels).

## Consequences

- No new dependency, no API change, no migration.
- Manual in-column ordering, filter state in the URL, a month-grid calendar and recurrence (P4-05)
  are left for later; the planner (P4-07) and the Eisenhower matrix (P4-08) build on these hooks.
- Tests: `components/tasks/tasks.test.tsx` (helpers, views, keyboard moves in en and fa, rollback on
  409, debounce, dialog), `e2e/browser/tasks.spec.ts` (journeys in en and fa, phone 360 px).
