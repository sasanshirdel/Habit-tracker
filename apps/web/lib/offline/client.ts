'use client';

import { OPERATION_ID_HEADER } from '@habit/shared-types';
import { useSyncExternalStore } from 'react';
import { api } from '@/lib/api/api';
import { isApiError } from '@/lib/api/errors';
import { createIdbStore, deleteIdb, deleteOtherUsersDbs, indexedDbAvailable } from './idb';
import {
  createMemoryStore,
  offlineDbName,
  type OfflineOp,
  type OfflineOpType,
  type OfflinePayloads,
} from './store';
import { createOfflineSync, type SyncState } from './sync';

/**
 * The browser's offline layer (backlog P8-02, ADR-0068): the page's one sync manager over
 * IndexedDB, Web Locks and BroadcastChannel, and what each queued write sends. Writes carry their
 * client operation id in `X-Operation-Id`, which the API deduplicates on these routes (P8-03,
 * ADR-0069: a retry after a lost response is answered from the stored response); check-ins also
 * send it in their body (ADR-0031).
 */

export function sendOfflineOp(op: OfflineOp): Promise<unknown> {
  const options = { headers: { [OPERATION_ID_HEADER]: op.id } };
  switch (op.type) {
    case 'habit.checkIn': {
      const { habitId, date, action, value } = op.payload;
      // No `expectedVersion`: the version seen when it was queued may be stale by the time it is
      // sent; the server applies the last write (conflict policy: P8-03, #71).
      return api.post(
        `/habits/${encodeURIComponent(habitId)}/check-ins`,
        {
          operationId: op.id,
          localDate: date,
          action,
          ...(action === 'set' ? { value: value ?? 1 } : {}),
        },
        options,
      );
    }
    case 'task.setStatus': {
      // P8-03 (ADR-0069): sent against the version the change was made on, so a task that
      // changed elsewhere meanwhile answers 409 `VERSION_CONFLICT` instead of being overwritten.
      const { taskId, status, expectedVersion } = op.payload;
      return api.patch(
        `/tasks/${encodeURIComponent(taskId)}`,
        { status, ...(expectedVersion === undefined ? {} : { expectedVersion }) },
        options,
      );
    }
    case 'capture.create':
      return api.post('/captures', { text: op.payload.text }, options);
  }
}

async function withWebLock(name: string, fn: () => Promise<void>): Promise<void> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return fn();
  // `ifAvailable`: another tab is replaying — this one skips its turn.
  await locks.request(name, { ifAvailable: true }, async (lock) => {
    if (lock) await fn();
  });
}

function broadcast(userId: string) {
  if (typeof BroadcastChannel === 'undefined') return { post() {}, listen() {}, close() {} };
  const channel = new BroadcastChannel(`habit-offline-${userId}`);
  return {
    post: () => channel.postMessage('changed'),
    listen: (fn: () => void) => {
      channel.onmessage = () => fn();
    },
    close: () => channel.close(),
  };
}

export const offlineSync = createOfflineSync({
  openStore: async (userId) => {
    if (!indexedDbAvailable()) return createMemoryStore();
    try {
      return await createIdbStore(userId);
    } catch {
      // Private mode or storage disabled: queue in memory for this page only.
      return createMemoryStore();
    }
  },
  destroyStore: async (userId) => {
    if (indexedDbAvailable()) await deleteIdb(offlineDbName(userId));
  },
  send: sendOfflineOp,
  newId: () => globalThis.crypto.randomUUID(),
  now: () => Date.now(),
  withLock: withWebLock,
  channel: broadcast,
});

/** Sign-in: other accounts' offline data never stays on a device someone else now uses. */
export function forgetOtherUsers(userId: string): Promise<void> {
  return deleteOtherUsersDbs(userId).catch(() => undefined);
}

/** Sign-out, account deletion: this user's offline data leaves the device. */
export function wipeOfflineData(): Promise<void> {
  return offlineSync.wipe();
}

export function useOfflineState(): SyncState {
  return useSyncExternalStore(offlineSync.subscribe, offlineSync.getState, offlineSync.getState);
}

/** The browser reports no network: a write goes straight to the queue. */
export function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** A write failed before any response arrived: it can wait in the queue. */
export function isNetworkFailure(error: unknown): boolean {
  return isApiError(error) && error.code === 'NETWORK_ERROR';
}

/**
 * Sends `direct` when online; when the browser is offline, or the request got no response, the
 * write is queued under `id` instead and `null` is returned (the caller keeps its optimistic
 * state). Without a signed-in store the original error stands.
 */
export async function sendOrQueue<T, K extends OfflineOpType>(
  direct: () => Promise<T>,
  type: K,
  payload: OfflinePayloads[K],
  id: string,
): Promise<T | null> {
  if (browserOffline() && offlineSync.isAttached()) {
    const queued = await offlineSync.enqueue(type, payload, id);
    if (queued) return null;
  }
  try {
    return await direct();
  } catch (error) {
    if (!isNetworkFailure(error) || !offlineSync.isAttached()) throw error;
    const queued = await offlineSync.enqueue(type, payload, id);
    if (!queued) throw error;
    return null;
  }
}
