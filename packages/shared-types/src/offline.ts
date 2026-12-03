/**
 * Offline operation queue (backlog P8-02, ADR-0068). Every write the web app replays from its
 * offline queue carries the operation's client id in this header, on the first attempt and on
 * every retry. The API does not read it yet: deduplication and conflict handling come with the
 * sync endpoint (P8-03, #71). Habit check-ins are already idempotent by their body `operationId`.
 */
export const OPERATION_ID_HEADER = 'X-Operation-Id';
