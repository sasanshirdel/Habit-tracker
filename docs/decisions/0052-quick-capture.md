# ADR-0052: Quick capture — a private inbox, converted to a task or a journal entry in one transaction

- **Status:** Accepted (P5-04)
- **Date:** 2026-12-01

## Context

Backlog P5-04 (#54). PRD Phase 5 lists "quick capture": write a note or task down from anywhere,
fast, and sort it later. The issue's scope is a capture inbox and converting a capture into a task
or a journal entry; acceptance is "capture in ≤ 2 interactions from any page", with e2e tests.

What already exists: tasks (P4-04, ADR-0040) with a transactional create path, and the private
journal (P5-03, ADR-0051) whose service is deliberately not exported and whose search depends on
an app-maintained `search_text`. The shell (P1-11) is a server component with a sidebar from `md`
and a five-slot bottom bar on phones; its primary sections are fixed by PRD §2.3 (a test keeps
them in step with ARCHITECTURE §7). There was no global keyboard shortcut yet.

## Decision

### 1. Data (migration `20261210090000_captures`, additive)

- `captures`: direct `user_id` FK (cascade), `text` (1..2000 characters, line breaks kept),
  `status` (`inbox` / `converted` / `discarded`), `converted_kind` (`task` / `journal`) and
  `converted_id`, `version`, timestamps. A CHECK ties the status to the conversion columns
  (`converted` ⇔ both set). Index `(user_id, status, created_at DESC, id DESC)` serves the list.
- `converted_id` is a **plain id, not a foreign key**: the task or entry may later be deleted (or
  purged after its 30-day window) without touching the capture, and one column covers both
  targets. The UI links to the new task or entry only right after converting.
- **Discard is soft** (status `discarded`, restorable — the web's "Undo"); **delete is hard**.
  Converted and discarded captures stay until the user deletes them or the account is deleted.
- At most **500 captures wait in the inbox** at once (409 `CONFLICT`, `inbox_limit`), serialised
  with a per-user advisory lock. Converted and discarded captures do not count.

### 2. Conversion: one transaction, through the owning modules

`POST /captures/{id}/convert` locks the capture (`FOR UPDATE`), checks `expectedVersion` (optional)
and that it is still in the inbox, creates the target and marks the capture `converted` in the same
transaction — so a capture never becomes two things and a failure leaves nothing half-done.

- **Task:** `splitCaptureForTask` (shared validation): the first non-blank line, whitespace
  collapsed, is the title (cut to 200 characters with "…"); the remaining lines are the notes; if
  the first line had to be cut, the notes keep the whole text. Optional `overrides.dueDate` and
  `overrides.priority`. Written through `TaskService.createWithin(tx, …)` — the existing create
  path, refactored to run inside a caller's transaction (no behaviour change for `POST /tasks`).
- **Journal:** body = the text, no title, entry date = the local date of the capture's
  `created_at` in the profile time zone (so a note jotted at 01:30 in Tehran belongs to that day),
  or `overrides.entryDate`. Written through `createJournalEntryWithin(tx, …)`, a **write-only**
  function the journal module now exports: it builds `search_text` with the shared normaliser, so
  the entry is searchable at once (Arabic ي/ك, Persian digits…). `JournalService` stays private; the
  captures module reads no journal data.

### 3. API (`/api/v1/captures`, signed in, CSRF on writes)

`POST /captures` (`{text}`, nothing else — the fast path), `GET /captures?status=&limit=&cursor=`
(newest first, keyset paging, `inboxCount`), `GET|PATCH|DELETE /captures/{id}` (edit requires
`expectedVersion` → 409 `VERSION_CONFLICT`; an unchanged text keeps the version; only inbox
captures can be edited), `POST /captures/{id}/convert`, `/discard`, `/restore`. Another user's
capture answers 404 like a missing one. No new error code (`CONFLICT` with `details.reason`
`not_in_inbox` / `not_discarded` / `inbox_limit`).

### 4. Privacy

Capture text is private user content in the same class as journal text: `text` was already on the
log redaction list; `capture`, `captures`, `captureText` and `draft` are added (logging e2e test).
The export gains a `captures` section (every capture, any status). No analytics, insights, AI or
admin access.

### 5. Web: global capture in two interactions

- **Openers:** a "Capture" button and an inbox link with the waiting count in the header from `md`
  (the shell's sections stay the PRD §2.3 list — the inbox is not a new section); a floating round
  button (56 px) on phones at the inline end, **above** the bottom bar (`bottom: 4.75rem + safe
area`), with extra bottom padding on the phone `main` so it never hides the end of a page; and
  the keyboard: **`Alt+N`, or `C` alone**, matched by physical key (`event.code`, so it works with
  a Persian layout). Neither fires when focus is in an input, textarea, select, combobox or
  contenteditable, while another dialog is open, with Ctrl/⌘/Shift, or on auto-repeat. Advertised
  with `aria-keyshortcuts`.
- **Dialog:** one dialog for the app (a tiny external store, since the shell is a server
  component), placed near the top so a phone keyboard does not cover it; the textarea is focused
  on open (`dir="auto"`). **Enter saves** (Ctrl/⌘+Enter too), **Shift+Enter** adds a line; IME
  composition is respected. So: open (1), type, Enter (2). Saved → the dialog closes, a toast
  "Saved to inbox" is announced, focus returns to the opener (or `main`).
- **Offline-friendly, kept simple:** the text is mirrored to `sessionStorage` while typing; a
  failed POST keeps the dialog open with an error and a "Try again" button, and the draft survives
  closing the dialog or reloading the tab. No background sync or queue.
- **Inbox** at `/{locale}/inbox` (not a section; reached from the header link and the dialog):
  newest first, "Make task", "Add to journal", "Edit" (inline, `expectedVersion`), "Discard".
  What was just sorted stays listed above the inbox with a link to the new task or entry, or
  "Undo" for a discard (restore), and is announced in a polite live region.

## Consequences

- Capturing is one small insert; triage is where the work happens. The two writers
  (`createWithin`, `createJournalEntryWithin`) keep task and journal rules in their own modules.
- A capture's link to what it became can dangle (plain id). Acceptable: the capture is history.
- `C` as a single-key shortcut can surprise someone who types while focus is on the page; it never
  fires in fields, and `Alt+N` is the documented primary.
- The draft lives in `sessionStorage` (per tab, cleared when the tab closes) — it does not follow
  the user to another device or tab.

## Alternatives considered

- **Nullable FKs per target** (`task_id`, `journal_entry_id`, `ON DELETE SET NULL`): referential
  integrity, but two columns and composite-FK drift work for little gain.
- **Hard delete on discard** with undo by re-creating: loses `created_at` (and so the journal
  date); the soft discard is cheaper and honest.
- **An inbox section in the navigation / bottom bar:** the bottom bar has no free slot and the
  sections follow PRD §2.3. The header link and the dialog link are enough for now.
- **A queue with background sync (service worker)** for offline capture: belongs to the offline
  work of PRD §3.13, not to this item.
- **`/` or `n` as the shortcut:** `/` is commonly search; `n` is "new" on several pages already
  planned. `Ctrl+K`-style palettes are a different feature.

## Owner decisions

ROADMAP owner decision **#42**.
