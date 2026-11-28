# Habit metrics: streaks and consistency

Precise definitions of the streak and consistency numbers the product shows for a habit (backlog
P3-05, issue #35, [ADR-0034](decisions/0034-streaks-and-consistency-metrics.md)). They are computed
by one pure function, `computeMetrics` in `@habit/habit-engine` (`packages/habit-engine/src/metrics.ts`),
on top of the occurrence statuses of P3-04 ([ADR-0031](decisions/0031-occurrence-status-and-check-ins.md)),
and served by `GET /api/v1/habits/{habitId}/metrics`. Nothing here is stored: every number is
re-derived from the habit's schedule versions, pauses/vacations and records, as of the user's
**today** in their profile time zone. The golden datasets in
`packages/habit-engine/src/test-support/fixtures/metrics/*.json` are worked examples of every rule
below; the test suite checks the engine against them.

## 1. Building blocks

Statuses (ADR-0031) say what each day **is**: Completed, Missed, Due, Skipped, Paused or Not
scheduled. Grace days keep a scheduled day **Due** for `graceDays` days after it before it becomes
Missed; frequency habits are judged per week/month **period** (`met`, `missed`, `in_progress`,
`not_required`).

### Unit

| Habit type                                                 | Unit (`unit`) | One unit is                                                                       |
| ---------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------- |
| binary, numeric, duration, negative, custom                | `day`         | a **scheduled day** (a day the version in effect asks for)                        |
| frequency ("N times per week / month", `times_per_period`) | `period`      | a **calendar week or month** of a version (week start / calendar of that version) |

A calendar period split by a schedule change (e.g. 3/week until Wednesday, 5/week from Thursday)
is still **one** unit: its parts are judged separately by P3-04 and merged here.

### Outcome of a unit

Only units that have started on or before today exist; nothing after today is counted.

| Day status (day habits) / period status (frequency)     | Outcome     | Effect on a streak | In the rate                      |
| ------------------------------------------------------- | ----------- | ------------------ | -------------------------------- |
| Completed / `met`                                       | `completed` | extends it by 1    | completed                        |
| Missed / `missed`                                       | `missed`    | **breaks** it      | missed                           |
| Due on today or a past day within grace / `in_progress` | `open`      | transparent        | left out (`open`)                |
| Skipped / `not_required`                                | `excused`   | transparent        | left out (`skipped` counts days) |
| Paused, Not scheduled                                   | —           | transparent        | left out                         |

"Transparent" means the unit neither breaks nor extends a streak: the units on either side of it
join up as if it were not there.

A split frequency period is `missed` if any part is missed, else `open` if any part is still in
progress, else `completed` if any part is met, else `excused` (nothing was required).

Consequences of ADR-0031 that apply unchanged:

- A value recorded on a Paused or Not-scheduled day changes nothing (the status stays Paused / Not
  scheduled). For frequency habits a completion on a paused day of a period still counts toward the
  period (ADR-0031 open decision 3).
- **"At most" habits** (negative, custom `at_most`): a day counts as completed only with an
  explicit check-in within the limit; a day without a record becomes Missed once its grace days are
  over; exceeding the limit is Missed at once — even today, so it breaks the current streak
  immediately (ROADMAP #21 item 2, owner decision pending).
- Each day is judged by the target of the version in effect **on that day**; raising a target does
  not re-judge earlier days.
- Archived habits: days from the archive date on are not tracked (transparent), so the metrics of an
  archived habit are frozen as of its archive date. A habit's end date works the same way.

## 2. Streaks

- A **streak** (run) is a maximal sequence of `completed` units with no `missed` unit between them.
- Its **length** is the number of completed units — scheduled days, or periods — **not** calendar
  days. A Mon/Wed/Fri habit done for two weeks has a streak of 6.
- Its **start** is the first day of its first unit and its **end** the last day of its last unit
  (for a period: its first/last covered day, so a streak of weeks ends on a Sunday, even when the
  current week was met early on a Wednesday).
- The **current streak** is the last run if no `missed` unit follows it up to today, else 0.
  A day that is still Due (today, or a past day within its grace days) and a frequency period still
  in progress are open, so they do **not** break the current streak; a period met before its end
  extends it at once.
- The **longest streak** is the longest run; on a tie, the most recent one.
- **Historical streaks** (`streaks`): every run that overlaps the requested window, oldest first,
  each with `current` and `truncated`.

### History bound

Streaks look back at most **1,830 days (five years) from today** (`METRICS_LIMITS.historyMaxDays`):
the history is `max(habit start, today − 1829) .. today`. `history.complete` says whether it
reaches the habit's start. When it does not, a run that touches the start of the history and has
no missed unit before it is marked `truncated: true` (it may have begun earlier, so the true
length can be larger). This bounds every metrics read to at most ~1,830 + 366 days of records,
read through the `(habit_id, local_date)` unique index; see ADR-0034 for why and the alternatives.

## 3. Completion rate

Over a window `from..to` (inclusive local dates; days after today contribute nothing):

```
rate = completed ÷ (completed + missed)        (null when completed + missed = 0)
```

counted in **occurrences**:

- day habits: `completed` = Completed days, `missed` = Missed days;
- frequency habits: each judged period counts its target after skips (ADR-0031) as required
  occurrences, of which `min(done, target)` are completed; `missed` = the shortfall of missed
  periods. Over-achievement in one period does not make up for another.

Left out: open units (`open` counts them — Due days, periods in progress), skipped days
(`skipped` counts them; a skip on a frequency day re-prorates the period target, ADR-0031),
paused and unscheduled days.

**Attribution:** each unit belongs to exactly one date — a day to itself; a period to its last
covered day, or today while it is still running. A unit counts in a window (or a bucket) when its
attribution date lies inside it, so adjacent windows never count a period twice.

## 4. Weekly and monthly consistency

`weekly` and `monthly` split the window into calendar weeks (the user's **week start** preference)
and months (the user's **calendar** preference: Gregorian, or Solar Hijri months for Solar Hijri
users — e.g. Farvardin 1405 = 2026-03-21..2026-04-20). Each bucket carries the same summary as the
completion rate (`completed`, `missed`, `skipped`, `open`, `rate`) for the units attributed to it,
its calendar `start`/`end`, and `partial` when the window covers only part of it. The buckets add
up exactly to the window's totals. (Frequency periods themselves use their own version's week start
and calendar, ADR-0030; only the series grid uses the current preferences.)

A bucket with nothing judged has `rate: null` — e.g. a fully paused week, or the current week of a
frequency habit still in progress.

## 5. Worked examples

All dates 2026; 2026-01-05 is a Monday; weeks start on Monday.

1. **Daily, binary, grace 0, today 18 Jan.** Done 5–7, nothing on 8, done 9–10, skipped 11,
   recorded "not done" on 12, done 13–17, nothing yet today.
   Runs: 5–7 (3), 9–10 (2, the skip is transparent, the 0 on the 12th breaks), 13–17 (5, current —
   today is open). Current 5, longest 5. Rate 10 ÷ (10 + 2) = 0.833; skipped 1, open 1. Week of
   5 Jan: 5 completed / 1 missed; week of 12 Jan: 5 / 1, open 1.
2. **Grace days.** Daily "8 glasses", grace 2, today 10 Mar. 8 on 2–5 Mar, 5 on the 6th, 9 and 8 on
   7–8, nothing on 9–10. The 6th is Missed (6 + 2 < 10); the 9th is still Due (9 + 2 ≥ 10) and today
   is Due, so the current streak 7–8 (2) is alive. With grace 0 the 9th is Missed and the current
   streak is 0.
3. **Pause.** Daily, paused Fri 9 – Sun 11 Jan, done 5–8 and 12–14 (and a value recorded on the
   paused 10th): one streak 5–14 of length 7 — the pause neither breaks nor extends it.
4. **Mon/Wed/Fri.** Done 5, 7, 9, 12, 14, nothing on Fri 16, done 19, 21 (today): streaks 5–14 (5)
   and 19–21 (2, current). A value on Saturday 10 is ignored (Not scheduled).
5. **3 times a week, today Wed 28 Jan.** Weeks of 5 Jan: 3 done (met); 12 Jan: 2 (missed);
   19 Jan: 4 (met); 26 Jan: 1 so far (in progress). Period streaks: week 5 Jan (1), week 19 Jan (1,
   current — the running week does not break it). Rate (3 + 2 + 3) ÷ (3 + 3 + 3) = 0.889; open 1.
   If two more are done by today, the running week is met: current streak 2 (19 Jan – 1 Feb).
6. **10 times a Solar Hijri month**, today 7 Azar 1405 (2026-11-28): Mehr 10 (met), Aban 9
   (missed), Azar 3 so far (in progress). Longest 1 (Mehr), current 0, rate 19 ÷ 20 = 0.95;
   the monthly series shows Mehr, Aban and a partial Azar.
7. **Time zones.** Done 1–8 Mar, nothing on the 9th. At 2026-03-10T05:00Z it is 10 March in
   Tehran — the 9th is Missed, current streak 0 — but still 9 March in Los Angeles (just after the US
   DST change) — the 9th is today and open, current streak 8. "Today" is always the profile time
   zone's (ADR-0031).
8. **"At most 0" (negative), grace 1, today 10 Jan.** 0 on 5, 6 and 8; nothing on 7 (Missed);
   nothing on 9 (still Due); 2 on 10 (over the limit: Missed at once). Streaks 5–6 and 8, current 0,
   rate 3 ÷ 5 = 0.6.

## 6. API

`GET /api/v1/habits/{habitId}/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD` — signed in (no CSRF for a
GET), rate-limit class `default`, owner-scoped (another user's habit, a deleted one or a missing one
→ 404 `NOT_FOUND`), archived habits readable. `from` and `to` together (at most 366 days) or
neither (the last 365 days up to today); anything else → 400 `VALIDATION_FAILED`. Response
`HabitMetrics` (OpenAPI): `{ habitId, today, unit, from, to, history, currentStreak,
longestStreak, streaks, completion, weekly, monthly }`.
