# ADR-0051: Journal — private entries, tags, Persian-aware prefix search and calendar history

- **Status:** Accepted (P5-03)
- **Date:** 2026-12-01

## Context

Backlog P5-03 (#53). PRD §3.6 asks for a daily journal with tags, search and calendar-based
history, an optional mood, and says journal content must remain private by default (AI may not
read it without an explicit opt-in; it is never shared). PRD §3.13 (offline) asks for explicit
conflict rules for journal edits: a stale offline client must never silently overwrite newer
server data. The issue's scope is the `JournalEntry` / `JournalTag` models, a PostgreSQL full-text
search configuration for Persian and English, and versioning for offline edits; acceptance "users
can write, tag, search and browse entries", with integration tests including Persian search, and
"journal content is excluded from logs, analytics and admin by default; consider encryption at
rest".

Constraints found in the repository: PostgreSQL 18 core has no Persian dictionary or stemmer, and
we add no extension (zhparser, hunspell dictionaries and similar are not available; `pg_trgm` is
not enabled by any migration — only `citext` and `btree_gist` are). The default text-search parser
classifies characters through the database's `LC_CTYPE`, so what counts as a word (and whether the
ZWNJ joins or splits) would depend on how the database was created. Persian text in the wild mixes
Arabic and Persian code points for the same letters (ي/ی, ك/ک), optional diacritics, tatweel, the
zero-width non-joiner inside words (کتاب‌ها, می‌روم), and Persian, Arabic-Indic or ASCII digits.

## Decision

### 1. Data (migration `20261209090000_journal`, additive)

- `journal_entries`: direct `user_id` FK (cascade), local `entry_date` (`date`, several entries per
  day allowed), optional `title` (1..200, one line), `body` (0..20,000 characters), optional
  `mood` 1..5 (`smallint`), `search_text` (derived, see §2), `version` (≥ 1), timestamps. CHECKs
  repeat the limits. Index `(user_id, entry_date DESC, created_at DESC, id DESC)` serves the list
  and its keyset cursor.
- `journal_tags`: per user, `name` 1..40 and `name_key` (lower-cased) unique per user — the task
  tag pattern of ADR-0040, but a **separate** table: journal content and its vocabulary stay apart
  from tasks (privacy), and renaming a task tag never touches the journal. At most 500 per user
  (`CONFLICT` `tag_limit`), 20 per entry.
- `journal_entry_tags`: the join with a direct `user_id` and composite FKs `(entry_id, user_id)` /
  `(tag_id, user_id)` (both the owner's), cascading.
- **Hard delete** for entries (with an optional `expectedVersion`), not the goals/tasks soft delete
  with a restore window: a deleted private entry should be gone, the UI asks for confirmation
  first, and there is no trash to leak or to purge. Tags outlive their entries until deleted.
- **Export:** a `journal` section with every entry (title, body, mood, tags, dates, version) and
  every tag; `search_text` is left out (it is derived from the title and body). The privacy
  integration test now requires the three tables' export decisions.

### 2. Search: app-normalised tokens, a GIN index, prefix `tsquery` — no parser, no extension

One normaliser in `@habit/habit-engine` (`journal-search.ts`) is shared by the API (stored text and
query) and the web (nothing re-normalises on the client; highlights come from the API). Per code
point: NFKD (Arabic presentation forms, full-width Latin), combining marks dropped (harakat,
superscript alef, hamza above/below, madda, Latin accents — so آ → ا, أ/إ → ا, ئ → ی, ۀ → ه),
Arabic ي/ى → Persian ی, ك → ک, ة/ە/ہ/ھ → ه, ٱ → ا, Persian ۰–۹ and Arabic-Indic ٠–٩ → ASCII digits,
tatweel and invisible bidi / format controls removed, lower case. Words are runs of letters,
digits, spacing marks and ZWNJ. A word containing a ZWNJ is indexed **joined and by each part**
(کتاب‌خانه → کتابخانه, کتاب, خانه); a query word is used joined only — so the query with or without
the ZWNJ, and either part, all match.

On every write the API stores the distinct tokens of title + body (≤ 64 characters each, ≤ 4,000
per entry) as a space-separated `search_text`. The index is
`GIN (array_to_tsvector(array_remove(string_to_array(search_text, ' '), '')))` — the tokens become
lexemes directly, so the database locale and text-search parser play no part (Prisma cannot declare
an expression index; `migrate diff` ignores it, checked). A query is every token as a prefix, all
required: `'tok1':* & 'tok2':*`, passed as a bound parameter cast to `tsquery`; tokens contain only
letters, digits and marks, and quotes / backslashes are escaped anyway, so user input cannot inject
`tsquery` syntax (`!`, `|`, `:*` in the box are just punctuation). No stemming in either language
(a design choice: predictable, language-neutral, "runn" finds "running" but "runs" does not find
"running"). Tag names are not searched (filter by tag instead). Results stay in date order (newest
first, keyset-paged), not rank order — the list is a journal timeline, filtered.

Highlighting: the API returns a snippet of the body around the first match (whitespace collapsed,
cut on word boundaries) and the match ranges in it and in the title, as UTF-16 offsets into the
original text, computed by mapping every normalised character back to its source character
(trailing diacritics included). The web marks them with `<mark>`.

### 3. Versioning and offline edits

`PATCH /journal/entries/{id}` **requires** `expectedVersion` (unlike tasks, where it is optional):
a stale edit answers 409 `VERSION_CONFLICT` with `details.currentVersion` and changes nothing. An
edit that changes nothing keeps the version. The web editor autosaves (800 ms after typing stops;
the first save creates the entry), and on a conflict stops saving and offers **Load the newer
version** (drop this edit) or **Keep mine** (re-read the version, then save over it on purpose).
A future offline queue (Phase 8) replays edits with the version they were made on and gets the
same answer.

### 4. Privacy

- Logging: the redaction key list (`common/logging/redact.ts`) now also masks `title`, `tags`, `q`,
  `searchText`, `snippet(s)` and `highlight` (it already masked `body`, `text`, `content`, `note`,
  `mood` and anything containing `journal`); access lines carry the route pattern, never a query
  string. An e2e test posts journal-shaped payloads and searches through the real routes and
  asserts none of the content reaches any log line. Error messages never echo content.
- No other module reads journal tables: `JournalService` is not exported from the module's public
  entry, so analytics, insights, AI and admin code cannot import it (ADR-0006 boundaries). Nothing
  journal-related is sent to client analytics.
- Owner scoping everywhere: another user's entry or tag answers 404 exactly like a missing one;
  searches, tag filters and calendar counts only ever see the owner's rows.

### 5. Encryption at rest: deferred (owner decision)

Application-level encryption of `title`/`body` is **not** added now. It would break server-side
search (the server could no longer build or match `search_text`, or would have to store a token
list that leaks the words anyway), it needs a key-management decision (per-user keys, KMS, rotation,
the deployment target — ROADMAP #3) that does not exist yet, and a key in an environment variable
next to the database protects little. Interim: rely on disk / volume encryption of the managed
PostgreSQL and its backups (deployment checklist), TLS in transit, owner scoping, no logging, and
the export / deletion paths. Recorded as ROADMAP #41 (3) with the options; no key secret is added.

### 6. API (`/api/v1`, signed in, CSRF on writes)

`GET /journal/entries?q&tag&from&to&mood&limit&cursor` (summaries: snippet + ranges, no body),
`POST /journal/entries`, `GET|PATCH|DELETE /journal/entries/{entryId}`,
`GET /journal/calendar?from&to` (≤ 92 days: the per-day entry counts of a Gregorian or Solar
Hijri month, which do not align, so the client sends its month's range rather than `?month=`),
`GET /journal/tags`, `PATCH|DELETE /journal/tags/{tagId}`. No new error code (`VERSION_CONFLICT`,
`CONFLICT` + `tag_limit`, `TAG_NAME_TAKEN`, `NOT_FOUND`).

### 7. Web `/{locale}/journal` (the existing Journal section)

Search box (debounced, `?q=`), tag and mood filters, the month calendar (user's calendar and week
start, locale digits; a dot on days with entries, counts in the accessible name; choosing a day
filters `?date=`), the list (title, date, highlighted snippet, `#tags`, mood; "Show more"), empty
states, and the editor on `?entry=new|<id>`: title, body (`dir="auto"`), date, mood (five toggle
buttons named in words), tag chips (Enter / comma / Persian comma, suggestions from existing tags),
save status in a live region, conflict choice, delete with confirmation. en/fa messages, RTL via
logical properties, 44 px targets on phones, no horizontal overflow at 360 px.

## Consequences

- Persian and English search work identically on any database locale, with one GIN index and no
  extension; Arabic-keyboard spellings, diacritics, ZWNJ variants and Persian digits all match.
- `search_text` duplicates the words of the entry in normalised form (same privacy class as the
  body; excluded from export, masked in logs). Changing the normaliser later needs a backfill
  (re-derive `search_text` for every entry) — cheap, no schema change.
- No stemming, no ranking, no phrase search, no fuzzy / typo tolerance; prefix-only matching of
  each word.
- Encryption at rest remains infrastructure-level until the owner decides on key management.
- Not in this item: quick notes / quick capture, voice-to-text, journal reminders, energy and
  stress tracking, journal summaries and AI reflection (later Phase 5 / 7 items), and a tag
  management screen (the API supports rename / delete; the web only adds and removes tags on an
  entry).

## Alternatives considered

- **`to_tsvector('simple', …)` over the raw text** (generated column): depends on the database
  locale's character classes and the parser's treatment of ZWNJ and Persian punctuation, and does
  not unify ي/ی or digits — rejected; the app-side normaliser is needed anyway.
- **`pg_trgm` / `unaccent`**: not enabled in this repository; adding an extension needs an owner
  decision. Trigram similarity would add typo tolerance and substring matches; a candidate later.
- **A Persian stemmer / Hunspell dictionary**: not in PG core, would need files on the server.
- **Soft delete with a 30-day restore window** (goals, tasks): more forgiving, but keeps private
  text after the user deleted it; the UI confirmation covers accidents.
- **Optional `expectedVersion` on edit**: lets a careless client overwrite newer text; required
  instead (PRD §3.13).
- **App-level encryption now**: see §5.
