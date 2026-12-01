# ADR-0053: Wellbeing check-ins — explicit opt-in, separate tables, deletable on or off

- **Status:** Accepted (P5-05)
- **Date:** 2026-12-01

## Context

Backlog P5-05 (#55). The PRD lists optional mood tracking (§ Phase 5, "optional mood/energy/stress
records") and a `MoodRecord` entity. The issue's scope is a `MoodRecord` model and a settings
toggle; acceptance is "off by default; data deletable", with integration tests; security note:
"sensitive data — explicit opt-in".

What already exists: the journal (P5-03, ADR-0051) has an optional 1–5 mood per entry; the log
redaction list already masks `mood`, `energy`, `stress` and `note` keys; the data export (P2-10,
ADR-0025) requires every user-owned table to declare an export decision and cascade from `users`.

## Decision

### 1. Opt-in: a `wellbeing_settings` row (migration `20261211090000_wellbeing`, additive)

- One row per user once they first choose; **no row = off** (so every existing and new account is
  off by default without a backfill). Columns: `enabled`, `consented_at`, timestamps; direct user
  FK (cascade). CHECK: `enabled` ⇒ `consented_at IS NOT NULL`.
- A separate table rather than a column on `user_preferences`: the consent time belongs with the
  flag, the preferences contract (P2-07) stays unchanged, and the wellbeing module owns both tables.
- `PUT /wellbeing/settings` with `enabled: true` **requires `consent: true`** (400 otherwise) and
  stores `consented_at` = now (kept while already on; renewed on a later opt-in; kept after opting
  out as the record of the last consent).
- **Turning it off keeps the records** unless the request says `deleteData: true`, which deletes
  them in the same transaction. Kept records stay hidden (no reads) but are exported and deletable.

### 2. Records: `mood_records`

- Direct `user_id` FK (cascade), `recorded_at` (server default now; a client value may not be more
  than 5 minutes ahead or before 2000) and `local_date` — the local date of `recorded_at` in the
  profile time zone at write time (a later zone change does not move old records, as for journal
  entries).
- `mood`, `energy`, `stress`: each `SMALLINT` 1..5 or null, **at least one set** (CHECKs on every
  column plus `any_metric`). Optional `note` ≤ 500 characters (CHECK), never logged.
- Several per day, at most **20 per local date** (409 `CONFLICT` `daily_limit`, serialised with a
  per-user-and-date advisory lock) to bound reads.
- **No journal link** (decided to leave out): a check-in is independent of an entry; the journal
  page only shows a prompt. Can be added later as a nullable composite FK `SET NULL`.
- Edits change values and the note only (time and date stay); no version column — a check-in is
  tiny and single-author, last write wins.

### 3. API under `/wellbeing`

- `GET|PUT /settings` (always available; `recordCount` so the UI can offer deletion while off).
- `GET /records?from&to` (local dates, ≤ 366 days, default the last 30 days to today, newest
  first), `POST /records`, `PATCH /records/{id}`, `GET /summary?from&to` (per-day average of each
  metric over that day's records, 2 decimals, days without records left out).
- **While off: 403 `FORBIDDEN` with `details.reason: wellbeing_disabled`** for every read and
  write of records and the summary. 403 rather than 404 so the client can tell "turn it on" from
  "not found"; no new error code.
- **Deletes always work, on or off:** `DELETE /records/{id}` (204; another user's id → 404) and
  `DELETE /records` (bulk, `{ deleted }`). "Data deletable" must not depend on opting back in.
- Cross-user requests answer 404 exactly like missing ones.

### 4. Privacy

- Export section `wellbeing`: `settings` (`null` if the user never chose, else `enabled`,
  `consentedAt`, `updatedAt`) and every record (also those kept while off). The section is always
  present (the registry lists every section); it is empty for users who never opted in.
- Log redaction: `wellbeing*` and `moodRecord*` key parts join the existing `mood` / `energy` /
  `stress` / `note` keys (unit + e2e test).
- The service is not exported; no other module (analytics, insights, AI, admin) reads these tables.
- Wording is neutral; the consent dialog states it is a personal note, not a medical or diagnostic
  tool. No scores, thresholds, advice or alerts.

### 5. Web

- **Settings → Wellbeing** (`/settings/wellbeing`, a new entry in the settings list): status,
  consent time, record count; "Turn on" opens a consent dialog (what is stored, private, exported,
  deletable, not medical) whose confirm stays disabled until the agreement box is ticked; "Turn off"
  opens a dialog with an "also delete all my check-ins" box (unticked = keep); "Delete all".
- **`/{locale}/wellbeing`** — not a new navigation section (PRD §2.3 sections stay fixed); reached
  from settings and a small prompt on the journal page shown only while on. While off it only
  explains and links to settings (no record request is made).
- The page: a check-in with three 1–5 segmented scales (buttons named "4 Good" — number and word,
  never colour alone; pressing again clears), an optional note, daily averages for 7 / 30 days in
  plain SVG (each metric has its own line style and marker shape, a legend and a data table), the
  last 30 days of check-ins with confirmed per-record delete, and "Delete all" with confirmation.
  No new dependency.

## Alternatives considered

- A `wellbeingEnabled` column on `user_preferences`: fewer tables, but the consent time would join
  the general preferences contract and the export's `account` section.
- 404 while disabled (hide the feature's existence): rejected — the UI needs to tell "off" apart.
- Deleting the data automatically on opt-out: rejected as a default (surprising loss); offered as
  an explicit choice instead.
- Extending the journal's mood: rejected — check-ins happen several times a day without writing.

## Consequences

- Two new user-owned tables with export decisions; account deletion cascades through `users`.
- Insights/AI (Phases 6–7) may only use wellbeing data after a separate, explicit opt-in.
- Owner questions are listed in ROADMAP "Outstanding decisions" #43.
