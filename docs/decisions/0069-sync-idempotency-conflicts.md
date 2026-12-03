# ADR-0069: Sync: server-side idempotency by operation id, task version conflicts, per-entity rules

- **Status:** Accepted (P8-03). The TTL, the route allow-list, the per-entity rules and the choice
  of per-route idempotency over a batch `POST /sync` are interim (ROADMAP decision #59).
- **Date:** 2026-12-04

## Context

Backlog P8-03 (#71) asks for an explicit sync API with idempotent operations and per-entity
conflict rules (PRD §3.13 "Data Synchronization", §8): stale clients must not overwrite newer data,
conflicts are shown to the user and never silently discarded, and sensitive, admin or payment
operations are rejected through sync. P8-02 (ADR-0068) built the client queue: habit check-ins,
task status changes and quick captures, replayed in order with `X-Operation-Id`. It left two gaps
for this item:

- a capture whose response was lost is created twice;
- a queued task status change overwrites a change made elsewhere (last write wins).

The check-in route was already idempotent by its body `operationId` (ADR-0031), and tasks already
have a monotonic `version` and an optional `expectedVersion` (ADR-0040). AGENTS.md prefers no new
dependency.

## Decision

### 1. Per-route idempotency, no batch endpoint

The queue keeps calling the normal routes, one write at a time, in order. A route opts in with
`@Idempotent()` (platform decorator, `common/idempotency/`). The sync module's global interceptor
then honours the client's operation id. The allow-list is exactly the routes the queue replays:

- `PATCH /tasks/{taskId}`;
- `POST /captures`;
- `POST /habits/{habitId}/check-ins`.

It is kept in `test/route-guards.e2e.test.ts`. Every **other** write that carries an operation id
is refused with 400 `BAD_REQUEST` (`details.reason: operation_not_syncable`): sign-in, account,
billing, AI and future admin writes can never be replayed through sync. That is #71's security
note. Reads ignore the header.

There is no batch `POST /sync`. One request per operation keeps every route's validation,
authorization, rate limits, OpenAPI and error mapping in one place. The queue already orders
writes and stops at a retryable failure, so a batch would add a second dispatch path for no new
guarantee. Checkpoints (pulling changes since a cursor) are not needed: after a replay the app
refetches its reads (ADR-0068). Both stay open in decision #59.

### 2. The idempotency record

Table `idempotency_keys` (migration `20261221090000_idempotency_keys`) holds one row per
`(user_id, key)`, unique. Columns:

- `user_id`: direct foreign key, `ON DELETE CASCADE`;
- `key`: 8–128 characters of `[A-Za-z0-9_-]`; the web app sends UUIDs;
- `method`, plus `route` (the route template, e.g. `PATCH /api/v1/tasks/:taskId`);
- `request_hash`: SHA-256 of method, path with query and canonical JSON body, with keys sorted;
- `status`: `in_progress` or `completed`;
- `response_status`, `response_body`;
- `created_at`, `completed_at`, `expires_at`. Ids live 7 days (`IDEMPOTENCY_TTL_DAYS`).

`Idempotency-Key` is accepted as a synonym of `X-Operation-Id`; both sent and different is 400.

The interceptor runs after the guards, so the request is already authenticated and CSRF-checked:

- **First attempt:** inserts an `in_progress` row. The unique index makes concurrent attempts race
  on the insert, so exactly one runs the handler. The other attempts read the row.
- **Success:** stores the status and the JSON body; 204 is stored as `null`.
- **Error:** deletes the claim. Errors are never stored, so a retry runs again.
- **Same id, same fingerprint, completed:** answers the stored status and body with
  `Idempotent-Replayed: true`. This header is exposed through CORS.
- **Same id, different fingerprint:** 422 `IDEMPOTENCY_KEY_REUSED`. This follows the IETF
  Idempotency-Key draft; the body-`operationId` routes keep their historical 409.
- **Same id while the first is still `in_progress`:** 409 `CONFLICT` with `details.reason:
operation_in_progress`. The queue treats it as retryable (backoff).
- **Abandoned or expired row:** an `in_progress` row older than 2 minutes, or any row past
  `expires_at`, is taken over.
- **Per user:** another user's identical id is a different row; it never replays or collides.

**Retention and export.** The hourly worker job `sync.idempotency-purge` deletes expired rows in
batches of 1000. It runs at minute 25 UTC, when no other hourly job runs. The table is **left out
of the data export**: it is a replay cache of responses already exported in their own sections. The
new `sync` section is `{}`. Account deletion cascades.

### 3. Per-entity conflict rules

| Entity / operation                     | Rule                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task status change (queued)            | **Optimistic concurrency, user decides.** The queue stores the task `version` the change was made on and sends it as `expectedVersion`. A task that changed since then answers 409 `VERSION_CONFLICT` with `details.current`, the task as stored now. The op becomes a **conflict**: never retried on its own, never dropped silently. |
| Habit check-in                         | **Last write per day wins.** A check-in is a per-day upsert by the user, so the latest one is the intent. It is deduplicated by operation id (header and body).                                                                                                                                                                        |
| Quick capture                          | **Append-only + idempotency.** No conflicts are possible; a replay answers the stored capture.                                                                                                                                                                                                                                         |
| Journal edits, schedule changes, other | Not queued offline (ADR-0068). Online edits already use `expectedVersion` with 409 `VERSION_CONFLICT`, and the editors show it.                                                                                                                                                                                                        |

The server rejects a stale write unless it changes nothing (ADR-0040). Without `expectedVersion`
(writes queued before this change) the last write still wins.

**Conflict UI.** "Changed elsewhere" appears in the header sync popover and as a toast when found.
It shows the task's title, your change and the status now, with two actions:

- **Keep server:** drops the queued change.
- **Apply mine:** re-queues it with `expectedVersion` = the server's current version, in its
  original place, and replays it.

Several status changes of one task queued offline all carry the same version. Once one is
accepted, the next ones are moved onto the version it produced, so the device never conflicts with
itself. After a replay with a conflict, the reads (and so the snapshot) are refetched. The stored
conflict keeps only the version, the status and the title, never notes.

## Consequences

- A capture or check-in retried after a lost response is applied once. A stale task change is shown
  to the user instead of overwriting newer data.
- The handler's write and the record's completion are not one transaction. If the process dies
  after the handler committed and before the record was completed, a retry is told to wait
  (`operation_in_progress`) for 2 minutes and then runs again. That could duplicate a capture: rare,
  accepted, documented.
- The 7-day TTL bounds deduplication: a write retried after 7 days runs again. The queue retries
  within minutes.
- Stored responses are the user's own task, capture and check-in JSON, kept at most 7 days. They are
  deleted with the account and are not in the export.
- The OpenAPI document lists `X-Operation-Id` / `Idempotency-Key` header parameters, the
  `Idempotent-Replayed` response header and the 422 `IdempotencyKeyReusedError` on the three routes.
  `TaskConflictError.details.current` is the task.

## Alternatives considered

- **Batch `POST /sync`** with per-operation results: duplicates routing, validation and authz;
  rejected for now (decision #59).
- **Redis for idempotency records:** fast and has TTLs. But it is a second store for user data, not
  covered by the account cascade, and lost with Redis; rejected.
- **Storing errors too:** a retry after a transient 5xx would replay the failure; rejected.
- **Field-level merge for tasks:** the queue only sends `status`, so a merge equals "apply mine";
  the user's choice is clearer.
- **Server wins silently:** violates "never silently discard user changes"; rejected.
