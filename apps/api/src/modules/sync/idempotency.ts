import { createHash } from 'node:crypto';
import { IDEMPOTENCY_TTL_DAYS, OPERATION_ID_PATTERN } from '@habit/shared-types';

/**
 * Pure rules of server-side idempotency (backlog P8-03, ADR-0069): reading the operation id,
 * fingerprinting a request, and deciding what a stored record means for a new attempt.
 */

export const IDEMPOTENCY_TTL_MS = IDEMPOTENCY_TTL_DAYS * 24 * 60 * 60 * 1000;

/** An `in_progress` record older than this is abandoned (its process died); a retry takes it over. */
export const IDEMPOTENCY_STALE_MS = 2 * 60 * 1000;

export type OperationIdHeader =
  { kind: 'none' } | { kind: 'invalid' } | { kind: 'key'; key: string };

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * The request's operation id from `X-Operation-Id` or `Idempotency-Key` (lower-case header
 * names, as Node gives them). Both present and different, an empty value or a value outside
 * {@link OPERATION_ID_PATTERN} is `invalid`.
 */
export function readOperationId(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): OperationIdHeader {
  const a = first(headers['x-operation-id']);
  const b = first(headers['idempotency-key']);
  if (a === undefined && b === undefined) return { kind: 'none' };
  if (a !== undefined && b !== undefined && a !== b) return { kind: 'invalid' };
  const key = (a ?? b)!;
  return OPERATION_ID_PATTERN.test(key) ? { kind: 'key', key } : { kind: 'invalid' };
}

/** JSON with object keys sorted at every level, so key order never changes the fingerprint. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 (hex) of the method, the path with its query, and the canonical JSON body. */
export function requestHash(method: string, url: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()}\n${url}\n${canonicalJson(body)}`)
    .digest('hex');
}

/** A stored record, as far as the decision needs it. */
export interface IdempotencyRecordView {
  requestHash: string;
  status: 'in_progress' | 'completed';
  responseStatus: number | null;
  responseBody: unknown;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * What an existing record means for a new attempt with `hash` at `now`:
 * - `take_over`: expired, or an abandoned `in_progress` — the attempt runs and owns the record;
 * - `mismatch`: the id was used for a different request — 422 `IDEMPOTENCY_KEY_REUSED`;
 * - `in_progress`: the first attempt still runs — 409 `CONFLICT` (`operation_in_progress`);
 * - `replay`: answer with the stored response.
 */
export type IdempotencyDecision =
  | { kind: 'take_over' }
  | { kind: 'mismatch' }
  | { kind: 'in_progress' }
  | { kind: 'replay'; status: number; body: unknown };

export function decide(
  record: IdempotencyRecordView,
  hash: string,
  now: Date,
): IdempotencyDecision {
  if (record.expiresAt.getTime() <= now.getTime()) return { kind: 'take_over' };
  if (record.requestHash !== hash) return { kind: 'mismatch' };
  if (record.status === 'in_progress') {
    return now.getTime() - record.createdAt.getTime() > IDEMPOTENCY_STALE_MS
      ? { kind: 'take_over' }
      : { kind: 'in_progress' };
  }
  return { kind: 'replay', status: record.responseStatus ?? 200, body: record.responseBody };
}
