import type { OfflineOp, OfflineOpType, OfflinePayloads, OfflineStore } from './store';

/**
 * The operation queue's rules (backlog P8-02, ADR-0068 §2), pure over an {@link OfflineStore}:
 * enqueue with a cap, replay in FIFO order, classify failures, back off.
 */

/** At most this many writes wait on the device; the next one is refused (`OFFLINE_QUEUE_FULL`). */
export const QUEUE_CAP = 200;

export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

export class QueueFullError extends Error {
  override readonly name = 'QueueFullError';
  readonly code = 'OFFLINE_QUEUE_FULL';
  constructor() {
    super('The offline queue is full');
  }
}

export function isQueueFullError(error: unknown): error is QueueFullError {
  return error instanceof QueueFullError;
}

/**
 * What a failed attempt means for the operation:
 * - `pause`: 401, the session is gone — stop replaying, keep everything (resumes after sign-in);
 * - `retry`: no response, a timeout, 5xx, 408 or 429 — try again later, with backoff;
 * - `fail`: any other 4xx — the server refused this write; the user retries or discards it.
 */
export type FailureClass = 'pause' | 'retry' | 'fail';

interface ErrorLike {
  code?: unknown;
  status?: unknown;
}

export function classifyFailure(error: unknown): FailureClass {
  const e = (typeof error === 'object' && error !== null ? error : {}) as ErrorLike;
  const status = typeof e.status === 'number' ? e.status : undefined;
  if (status === 401 || e.code === 'UNAUTHENTICATED') return 'pause';
  if (status === undefined) return 'retry'; // NETWORK_ERROR, TIMEOUT, or not an API error at all
  if (status >= 500 || status === 408 || status === 429) return 'retry';
  if (status >= 400) return 'fail';
  return 'retry';
}

export function errorCode(error: unknown): string {
  const code = (error as ErrorLike | null)?.code;
  return typeof code === 'string' ? code : 'NETWORK_ERROR';
}

/** Exponential backoff after `attempts` failures, ±20 % jitter, capped at five minutes. */
export function backoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

let seq = 0;

export interface EnqueueInput<K extends OfflineOpType> {
  id: string;
  userId: string;
  type: K;
  payload: OfflinePayloads[K];
}

/** Adds a write at the end of the queue, unless the queue is full. */
export async function enqueue<K extends OfflineOpType>(
  store: OfflineStore,
  input: EnqueueInput<K>,
  now: number,
  cap = QUEUE_CAP,
): Promise<OfflineOp> {
  const ops = await store.listOps();
  if (ops.length >= cap) throw new QueueFullError();
  seq += 1;
  const op = {
    id: input.id,
    userId: input.userId,
    type: input.type,
    payload: input.payload,
    createdAt: now,
    seq,
    attempts: 0,
    status: 'pending',
    lastError: null,
    nextAttemptAt: 0,
  } as OfflineOp;
  await store.putOp(op);
  return op;
}

export interface ReplayResult {
  sent: number;
  failed: number;
  /** A 401 stopped the replay. */
  paused: boolean;
  /** Pending operations left (waiting for backoff or after a retryable failure). */
  waiting: number;
}

export interface ReplayOptions {
  userId: string;
  now: () => number;
  random?: () => number;
}

/**
 * Sends the pending operations oldest first. A success removes the operation; a refusal (`fail`)
 * marks it failed and moves on; a retryable failure stores the backoff and **stops** (later
 * writes must not overtake it); a 401 stops and keeps everything. Failed operations are skipped
 * until the user retries them. Operations of another user are never sent.
 */
export async function replayQueue(
  store: OfflineStore,
  send: (op: OfflineOp) => Promise<unknown>,
  options: ReplayOptions,
): Promise<ReplayResult> {
  const result: ReplayResult = { sent: 0, failed: 0, paused: false, waiting: 0 };
  const ops = (await store.listOps()).filter(
    (op) => op.userId === options.userId && op.status === 'pending',
  );
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    if (op.nextAttemptAt > options.now()) {
      result.waiting = ops.length - i;
      return result;
    }
    try {
      await send(op);
      await store.deleteOp(op.id);
      result.sent += 1;
    } catch (error) {
      const kind = classifyFailure(error);
      const attempts = op.attempts + 1;
      const lastError = errorCode(error);
      if (kind === 'pause') {
        await store.putOp({ ...op, lastError });
        result.paused = true;
        result.waiting = ops.length - i;
        return result;
      }
      if (kind === 'retry') {
        const nextAttemptAt = options.now() + backoffMs(attempts, options.random);
        await store.putOp({ ...op, attempts, lastError, nextAttemptAt });
        result.waiting = ops.length - i;
        return result;
      }
      await store.putOp({ ...op, attempts, lastError, status: 'failed' });
      result.failed += 1;
    }
  }
  return result;
}

/** Puts a failed operation back in line (it keeps its place: FIFO by creation). */
export async function retryOp(store: OfflineStore, id: string): Promise<void> {
  const op = (await store.listOps()).find((o) => o.id === id);
  if (!op) return;
  await store.putOp({ ...op, status: 'pending', nextAttemptAt: 0 });
}

/** Makes every pending operation due now (the browser came back online, the tab regained focus). */
export async function resetBackoff(store: OfflineStore): Promise<void> {
  const ops = await store.listOps();
  await Promise.all(
    ops
      .filter((op) => op.status === 'pending' && op.nextAttemptAt !== 0)
      .map((op) => store.putOp({ ...op, nextAttemptAt: 0 })),
  );
}
