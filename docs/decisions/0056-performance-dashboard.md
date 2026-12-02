# ADR-0056: Performance dashboard — registry metrics on `/overview`, plain accessible charts, no chart library

- **Status:** Accepted (P6-02)
- **Date:** 2026-12-02

## Context

Backlog P6-02 (#58). PRD §3.7 (Performance Intelligence) lists the dashboard metrics — overall
habit completion, weekly and monthly consistency, active habits, completed / missed / skipped
occurrences, current and longest streaks, goal completion, task completion, focus time,
productivity trends — and visualisations (weekly / monthly charts, habit heatmaps, completion
trends, goal progress, focus trends, weekday comparisons). The issue's scope is "a chart library
(verify Recharts or an alternative) with RTL support" and "accessible chart alternatives
(tables)"; acceptance: all PRD dashboard metrics shown, with empty states for new users.

P6-01 (ADR-0055) delivered the numbers: 20 registry metrics in `@habit/habit-engine`, read
through `GET /analytics/definitions` and `GET /analytics/metrics?ids&period&from&to` (per period
of a day, a week from the user's week start, or a month of their calendar; ≤ 366 days). AGENTS.md:
numbers shown to users are computed by deterministic backend code; prefer no new dependency.
ADR-0001 lists Recharts 3.11.1 as **deferred** ("added when first needed"). The existing charts —
habit trends and the heatmap (P3-09, ADR-0037), goal progress (P4-02, ADR-0041), focus analytics
(P5-02, ADR-0050) and the wellbeing chart (P5-05, ADR-0053) — are plain SVG / HTML with data
tables, Persian digits and RTL mirroring, and no chart dependency.

## Decision

### 1. No chart library

The dashboard's charts are plain HTML / CSS (`apps/web/components/analytics/charts.tsx`), like
the earlier charts; **Recharts stays deferred** and no dependency is added (no `npm view` check,
ADR-0001 addendum or architecture allow-list change is needed). Reasons:

- The four shapes needed — a bar series, a calendar heatmap, a horizontal bar list and tiles —
  are a few dozen lines each, and the heatmap is the existing habit heatmap's grid
  (`heatmapColumns`, `weekOf`, `HeatSwatch`, the same keyboard model).
- RTL comes free: bars are flex items, so time runs right to left in fa without mirroring code,
  while an SVG library would need reversed scales and mirrored axes per chart.
- Accessibility is easier to own: each chart is a `figure` with an accessible name, a text
  summary, values printed as text (never colour alone) and a data table behind "Show as table"
  (`<details>`, a 44 px summary). The heatmap is an ARIA grid with one tab stop and arrow keys
  (mirrored in RTL); every cell is named with its date and count.
- Nothing animates, so reduced motion needs nothing; the bundle stays as it is; the CSP (no
  inline style tags) is untouched — only React style properties (bar sizes) are used, as in the
  focus charts.

Revisit when a chart needs zoom / brush, tooltips that follow the pointer, or many series.

### 2. `/overview` is the dashboard

The placeholder Overview page becomes the performance dashboard (`DashboardView`,
`apps/web/components/analytics/dashboard-view.tsx`). The `/insights` placeholder stays for P6-03.
Sections:

- **Period selector**: this week, this month (the user's week start and calendar), or a custom
  range of native date inputs (≤ 366 days, validated before the read). The covered dates are shown
  in the user's calendar (Solar Hijri in fa accounts) with the page locale's digits.
- **Habits**: tiles — completion rate (with completed · missed · skipped), consistency, current and
  longest streak (scheduled days, plus weeks / months of frequency habits), active habits; the
  **completion trend** with a day / week / month switch (30 days, 12 weeks or 12 months to today;
  the custom range when one is chosen); the **heatmap** (habits completed per date, 26 weeks on
  screens ≥ 768 px, 13 on phones, week columns from the user's week start); the **weekday
  comparison** (rows from the user's week start, rate in text plus a bar).
- **Goals** (active, completed, average progress, on track, off track), **tasks** (completed,
  overdue, on-time rate) and **focus** (time, sessions).
- Each section has "How is this calculated?" listing its metrics' names (en/fa messages) and the
  registry definition from `GET /analytics/definitions` — English text, marked `lang="en"
dir="ltr"`, with a note in fa that the definitions are English for now.
- **Empty states** per section for a new user (no habits tracked / no goals / no task activity /
  no focus time in the period), each linking to where it is created; skeletons while loading; the
  standard error state with retry (`QueryError`) per read.

### 3. Three reads, no API change

1. **Summary**: `period=week|month&from=today&to=today` — exactly one period, the one containing
   the user's today (computed in the browser from the profile time zone with `localDateAt`; the
   server answers the whole period) — or, for a custom range, `period=week&from&to`.
2. **Trend**: `ids=habits.completion_rate,habits.completed,habits.missed` at the chosen
   granularity.
3. **Heatmap**: `ids=habits.heatmap&period=week` over the shown weeks.

Weekday comparison, goals, tasks and focus come from the summary read.

### 4. Merging periods (custom ranges)

The browser only **merges** the periods of one answer, and only where the merge is exact under the
registry's definitions (`lib/analytics/dashboard.ts`, unit-tested):

- counts and seconds are summed (each occurrence, task, block or second belongs to one period);
- the completion rate is the pooled ratio of the summed completed and missed counts — the
  registry's own formula; weekday rows sum completed / missed per weekday and pool the same way;
- heatmap dates are united (each date belongs to one period);
- "as of" metrics (active habits and goals, streaks, average progress, on / off track, overdue
  tasks) take the **last** period's value, i.e. as of the end of the range;
- **consistency** (a mean of per-habit rates) and the **on-time rate** (its denominator is not
  returned) cannot be merged exactly, so for a custom range they show "—" with "Shown for a single
  week or month".

A custom range is read in **whole weeks** (the periods overlapping it), and the dashboard says so
("Whole weeks: … – …"), because consistency and streaks have no day values.

## Alternatives considered

- **Recharts 3.x** (the PRD's suggestion): responsive SVG charts, but RTL needs reversed axes per
  chart, tables and summaries would still be ours, it adds ~100 KB+ of client JavaScript and an
  ADR-0001 addendum, and none of the four shapes needs it.
- **A server-side "range" granularity** (one value for an arbitrary `from`..`to`): exact for every
  metric including consistency and the on-time rate, but it changes the engine, the API contract,
  the OpenAPI document and the snapshot model; left as an option (ROADMAP #46).
- **Day periods for custom ranges**: exact to the chosen dates for counts, but consistency and
  streaks have no day values and a year of days is 366 periods per read.
- **Persian definitions in the messages**: 20 translated definitions that must track the registry
  text; deferred until a native editor reviews them (ROADMAP #46).

## Consequences

- No API, migration, OpenAPI or dependency change; `@habit/habit-engine` is used in the web app
  only for date helpers (`localDateAt`, `addDays`), as before.
- The dashboard is as current as the analytics API (snapshots for closed periods, live values for
  the running one, ADR-0055).
- P6-03 (insights) can link from the dashboard sections; time-of-day analysis, category
  performance and annual trends (PRD §3.7) are not on the dashboard yet.
