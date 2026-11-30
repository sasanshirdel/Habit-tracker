# ADR-0044: Recurring tasks and reminder definitions

- **Status:** Accepted (P4-05)
- **Date:** 2026-11-30

## Context

Backlog P4-05 (#45). PRD §3.3 lists **Recurring tasks** and **Reminders** among the task features.
The tasks API exists since P4-04 (ADR-0040), the views since P4-06 (ADR-0043). The issue asks for a
pure recurrence engine plus reminder fields, with "recurring tasks generate correctly across
timezones" as acceptance, property and unit tests, and no new dependency. Reminders are only
**definitions** here: notifications are Phase 8, so nothing is sent or scheduled.

The habit engine (ADR-0029) already works on local ISO dates as integer day numbers (DST-proof),
converts Solar Hijri months in-repo, resolves "today" with `localDateAt(instant, zone)` and ships a
seeded property-test generator. Habits skip "day 31" in short months rather than clamping.

## Decision

### 1. Rule subset, stored as validated JSON

An RFC 5545 RRULE subset: `FREQ` daily / weekly / monthly / yearly, `INTERVAL` (1..365), `BYDAY`
(weekly: plain weekdays; monthly and yearly: with an ordinal such as `2MO`, `-1FR`, ordinals ±1..5),
`BYMONTHDAY` (1..31 and -1..-31 counted from the end), `BYMONTH` (yearly, one month), `WKST`
(Monday, Saturday, Sunday — the app's week starts) and at most one of `COUNT` (1..1000) or `UNTIL`
(a local date, inclusive).

It is stored as JSON, not RRULE text (`RecurrenceRule` in `@habit/shared-types`, validated by
`recurrenceRuleSchema` in `@habit/shared-validation`): every field present, `null` when unused,
lists sorted. JSON validates field by field with paths the UI can show, needs no parser on the
write path and can carry what RRULE cannot — **`calendar`**: monthly and yearly rules count
Gregorian or **Solar Hijri** months (the user's calendar preference), so "every month on the 1st"
means 1 Farvardin, 1 Ordibehesht … for a Persian user. The engine exports RRULE text both ways:
`toRRule` (answered as `recurrence.rrule`, `null` for Solar Hijri months) and `parseRRule` (with
RFC defaults from the anchor). The API does not accept RRULE text yet.

### 2. A pure engine in `@habit/habit-engine`

`recurrence.ts` (`listRecurrences`, `nextRecurrence`, `isRecurrence`, `toRRule`, `parseRRule`,
`assertRecurrenceRule`) reuses the engine's day numbers and calendars. No new package: the date
helpers, the Solar Hijri conversion and the property-test generator are already there, and the
architecture rules already allow api → engine and web → engine, so the web preview computes
exactly what the API will.

- **Anchoring.** The series anchor is the task's due date, else its start date (a repeating task
  needs one). Occurrences are local dates counted from the anchor; the first is the first matching
  date **on or after** the anchor (the anchor itself need not match); `COUNT` counts matches from
  there; `INTERVAL` counts days, weeks (from `weekStart`), months or years from the anchor's.
- **Short months: skip, never clamp** — as habits (ADR-0029) and RFC 5545: "day 31" has no April
  occurrence, 29 February only leap years, 30 Esfand only Solar Hijri leap years; `-1` is the way
  to say "last day".
- **Time zones.** Occurrences are dates, so DST and zone changes cannot move them. The only
  zone-dependent input is "today" (§3), resolved with the user's profile zone. Window 2000–2099.

### 3. Next occurrence on completion (not a pre-generated window)

A repeating task belongs to a **series** (`task_recurrence_series`: rule, `anchor_date`,
`latest_date`, `stopped_at`). When the series' latest occurrence goes from open (todo / in
progress) to **completed or cancelled**, the next occurrence is created as a **new task**: title,
notes, category, goal (dropped if archived or deleted since), priority, estimate, tags and
`before_due` reminders are copied; the checklist comes back unticked; status `todo`, no actual
time, no subtasks. Its due date is the next occurrence (or its start date when the series counts
start dates); the other date keeps its distance. Occurrences already in the past when the task is
closed (in the user's profile zone) are skipped — they still count towards `COUNT` — so finishing a
daily task three days late does not leave three overdue copies.

**Idempotency.** Only the task whose `recurrence_date` equals the series' `latest_date` hands
over; the series row is locked `FOR UPDATE` and `latest_date` moves to the new occurrence in the
same transaction. A retried PATCH, five concurrent completions, or reopening and completing an
older occurrence create nothing more. `UNIQUE (recurrence_series_id, recurrence_date)` backs it in
the database.

Why not a pre-generated window (e.g. the next 30 days as rows)? It needs a scheduled job to keep
the window full, fills lists and the board with future copies, multiplies work when the rule is
edited (delete/regenerate rows the user may have touched) and makes the cap of 500 listed tasks
bite. One open occurrence per series keeps lists honest and edits trivial; the calendar can still
show future dates with `listRecurrences` (the dialog previews the next three).

### 4. Editing and stopping

`PATCH /tasks/{id}` with `recurrence`:

- **a rule** on a task outside a series starts one, anchored on its current due (else start) date;
- **a different rule** on a task in an open series means **this and future**: the old series
  stops (`stopped_at`), a new series starts from this task's current date, and the task moves to
  it — earlier occurrences keep their link to the old series as history. The same rule is no
  change (no version bump);
- **`null`** stops the series; the task keeps its link (history). Stopping a stopped series is no
  change.

Moving a task's due date does not move its occurrence: `recurrence_date` stays, and the next
occurrence follows the schedule. While a series is open the task must keep a date (400 on
`recurrence`). Deleting the open occurrence ends the series in practice (undelete resumes it).
Subtasks never repeat (400; CHECK).

### 5. Reminder definitions

`reminders` on the task: at most five, distinct, each `before_due` (`daysBefore` 0..30 at a local
`HH:MM`; needs a due date and moves with it) or `on_date` (a local date at `HH:MM`; not copied to
later occurrences). Stored as a JSONB array on `tasks` (CHECK: an array of ≤ 5), not a table:
nothing queries them yet, and Phase 8 will materialise delivery rows with fire instants when it
schedules them. `reminderInstant` / `zonedInstant` (engine) compute the instant in the user's IANA
zone with `Intl` only — a skipped wall time moves forward by the gap, a repeated one takes the
earlier instant (Temporal's `compatible`). **Nothing is sent and no job is scheduled.**

### 6. API, migration, export

- `recurrence` and `reminders` on `POST /tasks` and `PATCH /tasks/{id}`; the `Task` contract adds
  `recurrence` (`seriesId`, `rule`, `anchorDate`, `occurrenceDate`, `active`, `nextOccurrenceDate`,
  `rrule`) and `reminders`. `POST /tasks/recurrence-preview` answers the next 1..20 dates of a rule
  (pure, stores nothing). No new error code: rule problems are 400 `VALIDATION_FAILED` on
  `body.recurrence…` / `body.reminders`. Owner scoping as every task route (cross-user 404).
- Migration `20261204090000_task_recurrence` (additive): table `task_recurrence_series` (own
  `user_id → users` FK, cascade; `UNIQUE (id, user_id)`), and on `tasks` the nullable
  `recurrence_series_id` + `recurrence_date` (composite FK to the owner's series, NO ACTION — series
  are only erased with their owner; CHECK both-or-neither and top-level only; unique per series and
  date) and `reminders JSONB NOT NULL DEFAULT '[]'`. `prisma migrate diff` shows no drift.
- Export: section `tasks` gains `recurrenceSeries`; each task carries its `recurrence` and
  `reminders`. Account deletion cascades.

### 7. Web

The task dialog gains a **Repeat** field — presets built from the anchor (every day; every weekday,
Saturday–Wednesday with Solar Hijri months; every week on its weekday; every month on its day or
its nth weekday; every year) and **Custom…** (interval and unit, weekday toggles with
`aria-pressed`, day of month or nth weekday, month, end never / after N / on a date) — with the rule
in words and the next three dates in the user's calendar (Solar Hijri month names and Persian
digits in fa), and a **Reminders** editor that says plainly nothing is sent yet. Cards and rows show
a "Repeats" badge whose accessible name is the rule in words. Weekly rules start their weeks on
Saturday with Solar Hijri months, else Monday. Logical CSS, ≥ 44 px targets on phones.

## Consequences

- Completing a repeating task is the only trigger: a task completed by being created completed
  does not hand over, and a series whose open occurrence is deleted or archived waits.
- `recurrence.active` is true only on the occurrence that will hand over; completed occurrences and
  stopped series answer `false`.
- No new dependency; no notification is sent.

## Owner decisions (ROADMAP #34)

1. Next occurrence on completion vs a pre-generated window.
2. Missed occurrences are skipped when a task is closed late (vs creating the overdue next one).
3. Short months skip "day 31" (vs clamping to the last day); `-1` means last day.
4. Rule edits apply "this and future" only (no "only this occurrence" / "all occurrences").
5. Subtasks are not copied to the next occurrence and never repeat themselves; the checklist is.
6. Reminders: ≤ 5, `before_due` (days before at a local time) and `on_date`; `on_date` is not
   copied; JSONB on the task until Phase 8.
7. Weekly week start follows the calendar (Saturday with Solar Hijri, else Monday) rather than the
   user's week-start preference; RRULE text is exported but not accepted by the API.
