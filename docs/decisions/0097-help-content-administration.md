# ADR-0097: Content administration part 1 — versioned bilingual help content in a strict text format, published by admins and read by signed-in customers

- **Status:** Accepted (P10-10 part 1). Every choice below is interim (ROADMAP decision #87).
- **Date:** 2026-12-15

## Context

Backlog P10-10 (#96), PRD §4 "Content Management": admins manage habit templates, categories,
translations, help articles / FAQ, notification templates and email templates; content changes are
versioned and can be rolled back. Acceptance criteria: **content changes are versioned and can be
rolled back; an admin can edit, preview and publish; customers see the published version only.**

What already exists: the admin platform (ADR-0083 … ADR-0089) with the permission catalogue —
`content.read` (Owner, Super Admin, Content Admin, Support Admin, Read-Only Analyst),
`content.write` and `content.publish` (Owner, Super Admin, Content Admin; decision #76) — and
`AdminAuditService` as the single audit writer (ADR-0087). The public landing page has a six-item
FAQ as static next-intl messages. There is no in-app help page, no content table and no rich-text
editor or HTML sanitiser dependency.

Binding constraints: no stored-XSS path from an admin to customers, both languages always (Persian
RTL + English LTR, ADR-0004), additive migrations only, no new dependency, every admin write audited
with a reason where it changes what customers see.

Part 1 covers **help articles and FAQ** — the content type that needs no other module to change.
Habit templates and categories, translations, notification / email templates and announcements are
part 2 (§5).

## Decision

### 1. Two tables: entries and immutable-once-published versions

Additive migration `20270119090000_help_content`:

- `content_entries` — `kind` (`faq` | `help_article`, CHECK), `slug` (lower-case words joined by
  single hyphens, ≤ 64, CHECK; unique per kind), timestamps.
- `content_versions` — `version` (≥ 1, unique per entry), `status` `draft` → `published` →
  `archived` (CHECK), `title_en` / `title_fa` (1 … 160), `body_en` / `body_fa` (1 … 5000; CHECK on
  trimmed length — both languages required), `sort_order` (0 … 10 000), `published_at` (NULL exactly
  when draft, CHECK). Partial unique indexes: **at most one draft and one published version per
  entry**. A CHECK refuses anything that starts like an HTML tag, closing tag, comment, doctype or
  processing instruction in any text column, so markup cannot be stored even by a direct write.

The draft is edited in place; publishing archives the previous published version; rollback
re-publishes an archived version unchanged (no copy); unpublish archives the published version.
Published and archived text is never edited, so every version customers ever saw stays readable.
System content: no user id, no admin id, not exported (privacy-test purposes list).

**Seed:** the six landing-page FAQ questions (en / fa, verbatim from the web messages) as published
version 1 of six `faq` entries, so the help page has content from the first deploy. The landing page
keeps its static copy (moving it to the database is decision #87 (3)).

### 2. A strict text format instead of HTML or Markdown

`@habit/shared-validation` `content.ts` defines the only format: plain text with **paragraphs**
(blank line), **bullet lists** (lines starting `- `) and **bold** (`**text**`). No links, images,
headings or HTML. Write rules (shared by the API and the admin form): NFC, `\r\n` → `\n`, trailing
spaces trimmed, at most one blank line in a row; refused: HTML-like markup (`<` followed by a
letter, `/`, `!` or `?` — "3 < 5" stays allowed), C0 / C1 control characters, bidirectional
embedding / override / isolate characters (U+202A–U+202E, U+2066–U+2069; ZWNJ / ZWJ and LRM / RLM
stay allowed — Persian needs them); titles are one line.

**Rendering:** `parseContentBlocks` returns a tree of paragraphs / list items / text runs; the admin
preview and the web help page build **React text nodes** from it — never `innerHTML` or
`dangerouslySetInnerHTML` — so even text that bypassed every write rule renders as literal text.
Admin preview and customer page render the same model, so what an admin previews is what customers
see.

### 3. Customer API: `GET /api/v1/help?locale=en|fa`

Signed in only (no `@Public`; decision #87 (1)), rate-limit class `default`, in the OpenAPI
document. Answers the **published** version of each entry in one language: help articles, then FAQ,
each by sort order then slug; per item kind, slug, title, body, version, published at. Never a draft,
an archived version or an admin identity. `Cache-Control: private, no-cache`. Server side, one Redis
key (`<SYSTEM_CACHE_PREFIX>:help-content:v1`, TTL 300 s) holds the published snapshot for every
instance; publish / rollback / unpublish delete it after the commit, so customers see the change on
their next request (the TTL bounds staleness if a delete is lost); Redis down or slower than 250 ms
→ read PostgreSQL.

### 4. Admin API `/api/v1/admin/content` (not in OpenAPI, ADR-0005)

| Route                                                 | Permission        | Does                                                        |
| ----------------------------------------------------- | ----------------- | ----------------------------------------------------------- |
| `GET entries`                                         | `content.read`    | every entry: kind, slug, published / draft version, titles  |
| `GET entries/:id`                                     | `content.read`    | one entry with every version's full text (for the preview)  |
| `POST entries` `{ kind, slug, draft, requestKey }`    | `content.write`   | new entry with draft version 1; slug taken → 409 `CONFLICT` |
| `PUT entries/:id/draft` `{ draft, requestKey }`       | `content.write`   | replace the draft in place, or create one (highest + 1)     |
| `POST entries/:id/draft/discard` `{ requestKey }`     | `content.write`   | delete the draft                                            |
| `POST entries/:id/publish` `{ version, reason, … }`   | `content.publish` | publish the draft **version the admin previewed**           |
| `POST entries/:id/rollback` `{ version, reason, … }`  | `content.publish` | re-publish an archived version as it was                    |
| `POST entries/:id/unpublish` `{ reason, requestKey }` | `content.publish` | hide the entry from customers (versions kept)               |

Every write runs under one transaction-scoped advisory lock, in one transaction with its audit
record (`admin.content.entry_created` / `draft_saved` / `draft_discarded` / `published` /
`rolled_back` / `unpublished`; before / after = published and draft version numbers with English
titles, never full bodies; reason where given; role). A retry with the same UUID `requestKey` finds
its success record (`details.attemptId`) and answers `changed: false` with no second change or
record. Publishing a version number that is not the current draft (it was published, discarded or
replaced by a newer draft) → 409 `CONFLICT`. **Known limit:** a draft is edited in place and keeps its
number, so a second admin's save to the _same_ draft between your preview and your publish is not
detected (last save wins; both saves are audited). The console narrows this — Publish is disabled
while the form has unsaved edits — but a draft revision token is part 2 (decision #87 (5)). Refusals (stale version, slug taken, nothing to publish / roll back) are audited
`refused` best-effort. Strict bodies; text rules as §2 (400 `VALIDATION_FAILED`). No step-up — content
publish is not in the step-up list of ADR-0086 (decision #87 (2)).

### 5. Admin console and web app

- **Admin `/content`** (nav item with `content.read`): entry list (titles in both languages, kind,
  slug, published / draft version); "New entry" (kind, slug, bilingual text) with `content.write`;
  the editor — en and fa title + plain textarea side by side (`dir` per language, tokens only), sort
  order, a **live side-by-side fa / en preview** from `parseContentBlocks`, Save draft / Discard draft;
  with `content.publish`: Publish vN (disabled while there are unsaved edits — the saved, previewed
  version is what gets published), Roll back to vN on archived versions, Unpublish — each in a
  confirmation dialog with a reason and a per-attempt request key. The form checks the shared rules
  before sending (UX only). Read-only roles see the same views with every control hidden or disabled.
  New localized error `CONFLICT`. fa / en identical keys, logical CSS.
- **Web `/{locale}/help`** (behind the auth gate, linked from Settings → Help; no primary nav item):
  guides as cards, FAQ as `<details>` disclosures, bodies rendered as text nodes; loading, empty and
  error states; content in the page's language via `GET /help?locale=`.

### 6. What part 1 does not build (part 2, decision #87 (6))

Habit templates and categories (needs the habits module to read admin-managed templates),
translation management of UI messages (next-intl catalogues are build-time files today), notification
and email templates (bound to the notification / email pipelines and their variables), in-app
announcements, links inside help text, public (signed-out) help, a second-approver flow.

## Consequences

- Admins can fix or add help text and FAQ in both languages and publish or roll back in seconds,
  audited, without a deploy; customers see only published, complete, bilingual text.
- The text format is deliberately poor: no links or headings. It removes the need for an HTML
  sanitiser dependency and makes stored XSS structurally impossible on every surface that uses the
  shared renderer model; richer formatting is an owner decision (#87 (4)) with its own ADR.
- Each help request costs one Redis read (or one small database read on a miss).

## Alternatives considered

- **Markdown with a library (e.g. remark / react-markdown) or rich text with an HTML sanitiser** —
  new dependencies, a larger XSS surface and features nobody asked for yet.
- **Store content as next-intl message files edited through Git** — not editable by a Content Admin,
  no publish / rollback.
- **Copy-on-rollback (rollback creates a new version)** — longer histories with duplicate text; the
  audit log already records which version was re-published, by whom and why.
- **One table with a JSON blob per version** — loses the DB CHECKs (both languages, lengths, no
  markup) that hold even for a direct write.
