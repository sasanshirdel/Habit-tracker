/**
 * Offline operation queue (backlog P8-02, ADR-0068) and server-side idempotency (P8-03,
 * ADR-0069). Every write the web app replays from its offline queue carries the operation's client
 * id in {@link OPERATION_ID_HEADER}, on the first attempt and on every retry. On the allow-listed
 * routes (task edit, capture create, habit check-in) the API stores the first response per user
 * and operation id for {@link IDEMPOTENCY_TTL_DAYS} days and replays it — with
 * {@link IDEMPOTENT_REPLAYED_HEADER}: `true` — for a retry of the same request; the same id with a
 * different request is 422 `IDEMPOTENCY_KEY_REUSED`, and a retry while the first is still running
 * is 409 `CONFLICT` with `details.reason` {@link OPERATION_IN_PROGRESS_REASON}. Any other write
 * that carries an operation id is refused (400 `BAD_REQUEST`, `details.reason`
 * {@link OPERATION_NOT_SYNCABLE_REASON}): only these routes can be replayed.
 */
export const OPERATION_ID_HEADER = 'X-Operation-Id';

/** Accepted as a synonym of {@link OPERATION_ID_HEADER} (the IETF draft's name). */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** Set (`true`) on a response the API replayed from its idempotency store. */
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

/** How long the API remembers an operation id. */
export const IDEMPOTENCY_TTL_DAYS = 7;

/** `details.reason` of the 409 `CONFLICT` for a retry while the first request still runs. */
export const OPERATION_IN_PROGRESS_REASON = 'operation_in_progress';

/** `details.reason` of the 400 for an operation id on a route that cannot be replayed. */
export const OPERATION_NOT_SYNCABLE_REASON = 'operation_not_syncable';

/** An operation id: 8..128 characters of `[A-Za-z0-9_-]` (the web app sends UUIDs). */
export const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
