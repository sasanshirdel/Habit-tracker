# ADR-0093: Background jobs and server error views — redacted queue reads, one audited retry, identifier-only error store

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

PRD §3.15 (System Management) and backlog P10-12 (#98) ask for queue / job dashboards and an
error view next to the module switches and maintenance mode built in part 1 (ADR-0091). Background
work runs on BullMQ queues in Redis (`system`, `email` — ADR-0026, P1-03); failed jobs stay in each
queue's failed set for 7 days (`DEFAULT_JOB_OPTIONS`) "until monitoring exists". Unexpected server
errors are only written to the structured log (P1-07) — there is no store the console could read.

Both views are risky in the same way: a job payload can carry a user id, an e-mail address or a
token hash; an error message or stack trace can echo request input or personal data. The views
must help an operator see that something is wrong and act on a stuck job without becoming a way
to read user data, and a write (retrying a job) must be authorised, freshly re-authenticated,
audited and safe to repeat.

## Decision

1. **Jobs view (read, `system.read`)** — `GET /api/v1/admin/system/jobs`: for every queue the API
   knows (`QUEUE_NAMES`), the counts waiting (incl. prioritized), active, delayed, failed and
   completed, whether the queue is paused, and the retention (failed 7 days, completed 24 hours).
   `GET /admin/system/jobs/:queue/failed?limit=1–50` (default 20): the latest failed jobs with id,
   job name, attempts made / allowed, created / processed / failed times, a **sanitized reason**
   and the payload's **top-level key names only**. Never a payload value, never a stack trace
   (BullMQ keeps it; the API does not read it). The reason is reduced to its first line, control
   characters dropped, every e-mail address, URL, UUID, long number, `key=value` secret, bearer /
   basic credential and long opaque string (tokens, hashes, base64) replaced by a placeholder, then
   clipped to 300 characters (`admin-jobs.policy.ts`, unit-tested). Job names and ids are shown
   only when identifier-like.
2. **Retry (write)** — `POST /admin/system/jobs/:queue/failed/:jobId/retry` needs a new
   permission **`system.jobs.write`** (step-up; Owner and Super Admin — deny by default, every other
   role refused) and a fresh step-up (ADR-0086). Only a job in the failed set moves back to waiting
   (BullMQ does this atomically), so the call is **idempotent**: a job already retried, running or
   done answers `200 { retried: false, state }` and changes nothing. Every call is audited through
   `AdminAuditService` (`admin.system.job_retried`, target `queue_job` + job id, details queue / job
   name / changed / role, before `{ state, attemptsMade }`, after `{ state }`); an unknown job is
   404 and audited as `refused`. The audit record is written after the Redis change (Redis and
   PostgreSQL share no transaction); if that write fails the request fails with 500 and the error
   view records it. Handlers are idempotent (ADR-0026), so a retried job may safely run again.
3. **No bulk or destructive queue actions**: no retry-all, clean, drain, remove, obliterate, pause
   or resume over HTTP (owner question, decision #83).
4. **Error store** — additive migration `20270116090000_system_error_events`: one row per request
   that ended in an **unexpected** 5xx (the exception filter's `unexpected` errors; known states
   such as `NOT_READY`, `SERVICE_UNAVAILABLE`, `QUEUE_UNAVAILABLE`, `AI_UNAVAILABLE` and every 4xx
   are not stored; this PR adds the operator-chosen states `MAINTENANCE`, `FEATURE_UNAVAILABLE`
   and `PAYMENT_UNAVAILABLE` to the filter's expected codes, so they are neither logged with a stack
   nor stored). Columns: time, request id, method, the matched **route template**
   (`/api/v1/habits/:id` — never the concrete URL or its query string), status, API error code, the
   thrown value's class name and an optional identifier-like driver code (`P2034`,
   `ECONNREFUSED`). **No message, stack trace, body, header, client address or user / session id
   is stored** — CHECK constraints bound every column to identifier-like text. The request id leads
   to the full structured log line for whoever has log access.
5. **Capture** — the platform defines the contract (`SERVER_ERROR_RECORDER` token and the pure
   reduction `serverErrorEventOf` in `common/errors`); the `system` module provides the store
   (`SystemErrorEventsService`) and the app factory hands it to the global `AllExceptionsFilter`
   when the root module has one (platform never imports a feature module — ADR-0006 / ADR-0016).
   Recording is fire-and-forget and can never change the response: at most 120 events per process
   per minute and 10 inserts in flight (the rest are counted and logged once a minute), a failing
   insert is dropped silently (the database may be the incident).
6. **Retention** — 30 days: events older than that are deleted at most once an hour per process
   (after a recorded error and on admin reads) and never returned. No worker job was added.
7. **Error view (read, `system.read`)** — `GET /admin/system/errors?hours=1|24|168|720&limit=1–100`:
   total in the window, groups by method / route / status / code / error class / driver code with
   count and first / last seen (top 50), and the latest events with their request ids.
8. **Console** — the System page (`/system`) shows, under the switches and maintenance, the queue
   counts, the failed jobs of a chosen queue with a Retry button (only with `system.jobs.write`,
   through the step-up prompt) and the grouped server errors per period (fa / en, logical CSS).
9. **No new dependency** (BullMQ, Prisma and the console primitives already exist). The routes are
   admin-only and not in the OpenAPI document (ADR-0005).

## Alternatives considered

- **Show job payloads to the Owner only** — still personal data in a staff screen with no
  support-access reason or audit (P10-07); key names are enough to tell jobs apart. Rejected for
  now (owner question).
- **Store sanitized error messages** — redaction of free text is best-effort; class + code + route
  identify a bug well enough, and the request id finds the log line. Rejected.
- **Bull Board / Arena / a hosted error tracker (Sentry, …)** — a new dependency, a second web UI
  with its own auth, or a new data processor receiving stack traces; out of scope until P12-05
  (observability). Rejected.
- **A daily worker purge job for error events** — more moving parts (schedule, handler, tests) for
  a table capped at ~120 rows per process per minute; the opportunistic hourly prune plus the
  query-time cut-off is enough. Revisit with P12-05.
- **Reuse the log pipeline** — logs go to stdout for the platform to collect; the API cannot read
  them back, and the console must not depend on a log vendor.

## Consequences

- A burst of unexpected errors writes at most ~120 small rows per API process per minute.
- Operators can see stuck queues and requeue one failed job at a time with full audit; they cannot
  read what a job was about beyond its name and field names.
- The error view shows that and where something broke, not why: diagnosis still needs log access
  by request id.
- `system.jobs.write` is a new catalogue entry: the RBAC matrix test, the route-guards inventory and
  the RBAC integration matrix pin it.
- Owner questions: ROADMAP decision #83.
