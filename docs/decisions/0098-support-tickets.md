# ADR-0098: Support tickets part 1 — plain-text tickets from signed-in customers, an audited admin queue, no access beyond the ticket

- **Status:** Accepted (P10-11 part 1). Every policy choice below is interim (ROADMAP decision #88).
- **Date:** 2026-12-15

## Context

Backlog P10-11 (#97), PRD §4: support ticketing — `SupportTicket` / `SupportMessage` with status,
priority, internal notes and responses; a user-facing support form; email notifications.
Acceptance: **tickets flow from user to admin and back**; security: **internal notes are never
exposed to users**.

What already exists: the admin platform (ADR-0083 … ADR-0089) whose permission catalogue already
names `support.tickets.read` and `support.tickets.reply` (held by Owner, Super Admin and Support
Admin; ADR-0086, decision #76); the user-management conventions of ADR-0094 (masked e-mail unless
`users.email.read`, audited reads of customer records, per-attempt UUID `requestKey`); the content
admin conventions of ADR-0097 (writes serialised and audited in their transaction; the strict text
rules in `@habit/shared-validation` refusing HTML-like markup, control and bidi override
characters); the user-data export registry and the cascade-on-purge rule (ADR-0025).

Constraints: support staff must not get access to a customer's habits, journals or AI
conversations through a ticket (decision #84 Q5 is still open); there is no e-mail provider for
notifications; no attachments without a storage / scanning design; additive migration only; no new
dependency.

## Decision

### 1. Two user-owned tables

Additive migration `20270120090000_support_tickets`:

- `support_tickets` — `user_id` (→ `users`, ON DELETE CASCADE), `category` (`account` | `billing` |
  `bug` | `feature` | `other`, CHECK), `subject` (one line, 1 … 160, no HTML-like markup, CHECK),
  `status` (`open` | `pending` | `resolved` | `closed`, CHECK, default `open`),
  `assigned_admin_id` (a plain UUID — **no foreign key**: customer tables never reference the admin identity domain, ADR-0083; admin identities are disabled, never deleted), `request_key` (UUID, unique),
  `last_message_at`, timestamps. Indexes by owner and by status, newest activity first.
- `support_messages` — `ticket_id` (cascade), `user_id` (the ticket owner's, cascade — export and
  purge scope), `author_type` (`user` | `admin`; a `user` message has no admin id, CHECK),
  `author_admin_id` (plain UUID, no foreign key), `body` (1 … 4000, no HTML-like markup, CHECK), `request_key`
  (UUID, unique), `created_at`. Messages are never edited.

Both tables are customer data: in the data export (new section `support` — every ticket with its
thread as the customer sees it, no staff identity) and erased by the account purge (cascade). The
privacy integration test covers both through the export registry.

### 2. Status model

`open` (waiting on support) → a support reply moves it to `pending` (waiting on the customer); a
customer reply moves any non-final ticket back to `open` (a reply to `resolved` reopens it).
`closed` is final for replies on both sides (409 `CONFLICT`, reason `ticket_closed`); an admin may
change the status to any value (including reopening). An unknown stored status is treated as
`closed` (fail closed).

### 3. Customer API (`/api/v1/support/tickets`, in OpenAPI, tag `Support`)

Signed in; writes need the CSRF token; core (no module switch, so support stays reachable while
optional modules are off).

- `GET /support/tickets` — your tickets, newest activity first, at most 100 (no paging in part 1).
- `POST /support/tickets` `{ category, subject, message, requestKey }` → 201 the ticket. Rate-limit
  class **`support-ticket`: 5 per hour per user, fails closed**.
- `GET /support/tickets/:id` — the thread, oldest first; a support reply is `author: 'support'`
  with no admin id.
- `POST /support/tickets/:id/messages` `{ message, requestKey }` → 201 the ticket.

**Isolation:** every query is scoped to the signed-in user; another user's ticket answers 404
exactly like a missing one (integration-tested for read, reply and list). **Idempotency:** a retry
with the same `requestKey` answers the same ticket / message (unique keys; a concurrent duplicate
create is caught by the unique index); a key already used by another account or request → 409
`CONFLICT` (`request_key_reused`), revealing nothing.

**Text:** `@habit/shared-validation` `support.ts` reuses the content text rules — NFC, normalised
line breaks, HTML-like markup, C0 / C1 control and bidi override characters refused; the database
CHECKs refuse markup and bound lengths on a direct write too. The web app and the console render
messages as React text nodes with `white-space: pre-wrap` — never parsed, never HTML.

### 4. Admin API (`/api/v1/admin/support`, not in OpenAPI)

- `GET tickets?status=&assigned=me|unassigned&cursor=&limit=` and `GET tickets/:id` need
  `support.tickets.read`. **Both reads are audited in the same transaction**
  (`admin.support.tickets_listed`, `admin.support.ticket_viewed` with the owner's user id). The
  e-mail is masked unless the role holds `users.email.read` (ADR-0094).
- `POST tickets/:id/reply` `{ message, requestKey }`, `POST tickets/:id/status`
  `{ status, requestKey }`, `POST tickets/:id/assign` `{ to: 'me' | 'nobody', requestKey }` need
  `support.tickets.reply` (no step-up: no money or account state changes). Each runs under the
  ticket's row lock in one transaction with its audit record (`admin.support.replied |
status_changed | assigned`, before / after = status and assignee); a retry with the same key
  finds its success record and answers `changed: false`; a no-op (same status / assignee) answers
  `changed: false` without a record; a reply to a closed ticket is refused and audited `refused`.
- **The audit log never holds a subject or message text** (integration-tested with a sentinel).
- Tickets of accounts in their deletion grace period are treated as not existing (404, hidden from
  the queue), like the user directory.
- **Scope:** the admin service reads only `support_tickets`, `support_messages` and the owner's
  e-mail. Nothing about a ticket grants or widens access to habits, journals, AI conversations or
  any other customer record (decision #84 Q5 stays open; decision #88 (6)).

No new permission: the catalogue's `support.tickets.read` / `support.tickets.reply` are used as
they were mapped in P10-04 (Owner, Super Admin, Support Admin), so the start-up declaration check
and the RBAC matrix test are unchanged.

### 5. Consoles

- Admin: Support page `/support` (nav gated on `support.tickets.read`): queue with status and
  assignment filters, masked e-mail, thread view, reply (shared plain-text rules before sending),
  status change, assign to me / release; read-only without `support.tickets.reply`; fa / en.
- Web: Support page `/{locale}/support`, linked from Settings → Support: privacy note, ticket list,
  new-ticket form (topic, subject, message), thread with replies labelled "Support", reply form;
  closed tickets take no reply; loading / empty / error states; fa / en, logical CSS. Online only
  (not queued by the offline sync).

## Not in part 1 (part 2 or owner decision #88)

Priority, internal notes, e-mail / in-app notifications, attachments, SLA timers and automatic
assignment, a retention period shorter than the account's life, support viewing the account behind
a ticket, canned replies, customer satisfaction.

## Consequences

- Customers can reach support and see replies; support staff work a queue with audited reads.
- Ticket text is customer-authored personal data in two new tables, exported and purged with the
  account; it is never logged and never copied to the audit log.
- Fail-closed rate limit: during a Redis outage nobody can open a ticket (replies still work).
- Reversible: dropping the two tables and the module removes the feature; no existing table
  changes.

## Alternatives considered

- **Reuse notifications or e-mail threads** — no e-mail provider exists; a ticket thread needs its
  own audited store.
- **One table with messages as JSON** — loses per-message idempotency, CHECKs and ordering.
- **New permissions (`support.tickets.write`)** — the catalogue already had `support.tickets.reply`
  mapped to the right roles; a new one would change the matrix for no gain.
- **Advisory lock for all ticket writes (as in ADR-0097)** — a row lock per ticket serialises the
  writes that conflict without blocking unrelated tickets.
