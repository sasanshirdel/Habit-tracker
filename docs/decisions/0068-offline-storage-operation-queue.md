# ADR-0068: Offline storage and operation queue — per-user IndexedDB, FIFO replay, snapshot read model

- **Status:** Accepted (P8-02). The operation set, the snapshot contents, the conflict stance and
  the limits are interim (ROADMAP decision #58).
- **Date:** 2026-12-03

## Context

Backlog P8-02 (#70) asks for local persistence and queued operations with client-generated ids for
habit check-ins and task updates: an IndexedDB schema, a queue with retry/backoff and a sync-state
UI, with "check-ins made offline sync when online" as its acceptance criterion and "encrypt or
minimise sensitive data stored locally" as its security note. P8-01 (ADR-0067) shipped the service
worker but deliberately caches no page HTML and no API response, and left the offline data policy to
this item. The sync endpoint with server-side idempotency, versions and conflict resolution is
P8-03 (#71). The check-in route is already idempotent by a body `operationId` (ADR-0031); task and
capture writes are not. AGENTS.md prefers no new dependency; `fake-indexeddb` is not in the
lockfile.

## Decision

### 1. Storage: one IndexedDB database per user, hand-written wrapper

`apps/web/lib/offline/`: `store.ts` defines the `OfflineStore` interface (queue + snapshots), an
in-memory implementation and the schema; `idb.ts` implements it on IndexedDB in ~100 lines (no
`idb`, no Dexie). The database is `habit-offline-<userId>`: nothing of one account is opened while
another is signed in. Schema versioning: `MIGRATIONS[n]` upgrades version `n → n+1` inside
`onupgradeneeded` (append-only; v1 = object stores `queue` keyed by `id` with an `order` index on
`[createdAt, seq]`, and `snapshots` keyed by `key`). A connection closes itself on `versionchange`
so a newer tab can upgrade. Without IndexedDB (or when opening fails, e.g. private modes) the
in-memory store is used for the page's lifetime.

**Cleared** on sign-out (`signOut`), on revoking the current session, and on account deletion: the
stores are emptied, the connection closed and the database deleted. On sign-in, every other
account's `habit-offline-*` database on the device is deleted (where `indexedDB.databases()`
exists). A session that merely **expires** keeps the queue (it resumes after the same user signs
in again). Settings → "Offline data" clears it on request and says how many unsynced changes would
be lost.

### 2. Queue

An entry is `{ id (UUID, the client operation id), userId, type, payload, createdAt, seq,
attempts, status: pending|failed, lastError, nextAttemptAt }`. Types: `habit.checkIn`
(set/skip/clear — covers check-in and undo), `task.setStatus` (complete / reopen / any move), and
`capture.create` (quick capture). Task creation and other edits are not queued (they need
client-side ids for new records and conflict handling — P8-03).

- **When a write is queued:** the browser reports offline, or the direct request failed with no
  response (`NETWORK_ERROR`). Otherwise the existing online path runs unchanged. The TanStack
  mutations use `networkMode: 'always'` so they queue instead of pausing in memory.
- **Optimistic UI:** a queued write keeps its optimistic state (no rollback, no refetch).
- **Replay:** FIFO by `createdAt`/`seq`, one tab at a time (Web Locks
  `habit-offline-replay-<userId>`, `ifAvailable`), triggered by `online` (backoff reset), window
  focus / visibility, every 30 s while writes wait, after attach (sign-in / page load), and "Sync
  now". BroadcastChannel `habit-offline-<userId>` refreshes the counts of the user's other tabs.
  After a replay that sent something, habits, tasks, captures and goal links are refetched.
- **Failures:** 401 → **pause**, keep everything; resumes when the session is confirmed again. No
  response, timeout, 5xx, 408, 429 → **retry** with exponential backoff (2 s doubling, ±20 % jitter,
  capped at 5 min) and **stop** — later writes never overtake an earlier one. Any other 4xx →
  **failed**: kept, listed for the user with Retry (back in line at its original place) and Discard;
  later writes continue.
- **Cap:** 200 entries; the next write is refused (`OFFLINE_QUEUE_FULL`) and the UI shows the error.
- **Operation id on the wire:** every replayed write sends `X-Operation-Id: <id>` (constant
  `OPERATION_ID_HEADER` in `@habit/shared-types`, added to the API's CORS allow-list); a check-in
  also sends it as its body `operationId`, which the API already deduplicates. The API ignores the
  header until #71. There is no `Idempotency-Key` support in the API today.
- **Versions:** queued writes are sent **without `expectedVersion`** (the version seen when queued is
  stale after the first queued write of the same record): last write wins until #71 adds conflict
  detection.

### 3. Snapshot read model

`snapshot.ts` reduces two reads before they are stored: **this week's habits matrix**
(`GET /habits/week`, current week, all categories — the week holds today's habits and check-ins;
habit descriptions dropped) and **the open tasks** of the default task list (to do / in progress,
notes dropped). Saved after each successful read of those default views. When the read fails with
no response (or waits offline with nothing cached), the habits and tasks screens render the
snapshot **with the queued writes applied** and a "Offline — … last updated {time}" note (fa/en).
**Never stored:** journal, mood/wellbeing, the capture inbox, AI conversations, goals, analytics.

Because page HTML is still never cached (ADR-0067), the snapshot serves a page that is open or
whose HTML still loads while the API is unreachable; a cold start with no network shows the offline
page as before.

### 4. UI

A header indicator (`SyncStatus`, ≥ 44 px) appears only while writes wait or failed: the count, and
a popover with the explanation, "Sync now", a paused note after a 401, and the failed list with
Retry / Discard. The offline banner and the quick-capture confirmation now say that check-ins, task
completions and captures are kept on the device. fa/en, logical CSS, Persian digits through ICU.

## Consequences

- Check-ins, task completions and captures made offline reach the server when the app is back
  online; the user sees what is waiting and what was refused.
- A capture whose response was lost may be created twice until #71 deduplicates by
  `X-Operation-Id`; a task status replayed after the task changed elsewhere overwrites the status
  (last write wins). Both are recorded for #71.
- Queued capture text and check-in/task data sit unencrypted in IndexedDB until sent or the user
  signs out. We chose minimisation and sign-out deletion over client-side encryption: a key kept
  in the same browser protects nothing against someone who can read the profile.
- Unit tests run against the in-memory store; real IndexedDB, Web Locks and offline emulation are
  covered by Playwright (`offline-queue.spec.ts`).

## Alternatives considered

- **`idb` / Dexie:** small and good, but a dependency for a two-store schema; rejected (AGENTS.md).
- **One shared database with a `userId` index:** simpler deletes per user are harder to guarantee
  and another user's rows would be readable by the page; rejected.
- **TanStack Query's persisted mutations:** in-memory pause/resume, no ordering across reloads, no
  failure list; rejected.
- **Background Sync API:** Chromium-only and needs the worker to authenticate; left to a later
  item.
- **Caching page HTML for offline cold starts:** rejected in ADR-0067 (nonces, per-user pages).
