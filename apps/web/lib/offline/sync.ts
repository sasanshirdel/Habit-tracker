import {
  enqueue,
  replayQueue,
  resetBackoff,
  resolveConflict,
  retryOp,
  type ReplayResult,
} from './queue';
import type {
  OfflineOp,
  OfflineOpType,
  OfflinePayloads,
  OfflineSnapshot,
  OfflineStore,
  SnapshotKey,
} from './store';

/**
 * The offline sync manager (backlog P8-02, ADR-0068): owns the signed-in user's store, the queue's
 * state for the UI (an external store for `useSyncExternalStore`) and replay. Every dependency is
 * injected, so the browser wiring (`client.ts`) is the only part that touches IndexedDB, Web Locks
 * and BroadcastChannel, and this part is unit-tested.
 */

export interface SyncState {
  userId: string | null;
  /** Writes waiting to be sent. */
  pending: number;
  /** Writes the server refused, for the user to retry or discard (oldest first). */
  failed: OfflineOp[];
  /** Changes of records that changed elsewhere (P8-03), for the user to resolve (oldest first). */
  conflicts: OfflineOp[];
  /** A 401 stopped replay; it resumes when the session is confirmed again. */
  paused: boolean;
}

export interface SyncDeps {
  openStore(userId: string): Promise<OfflineStore>;
  /** Removes the user's storage from the device for good. */
  destroyStore(userId: string): Promise<void>;
  send(op: OfflineOp): Promise<unknown>;
  newId(): string;
  now(): number;
  random?: () => number;
  /** Runs `fn` only if no other tab of this user holds the replay lock (Web Locks). */
  withLock?(name: string, fn: () => Promise<void>): Promise<void>;
  /** Tells the user's other tabs that the queue changed (BroadcastChannel). */
  channel?(userId: string): { post(): void; listen(fn: () => void): void; close(): void };
}

const EMPTY: SyncState = { userId: null, pending: 0, failed: [], conflicts: [], paused: false };

export function createOfflineSync(deps: SyncDeps) {
  let state: SyncState = EMPTY;
  let store: OfflineStore | null = null;
  let opening: Promise<OfflineStore | null> | null = null;
  let channel: ReturnType<NonNullable<SyncDeps['channel']>> | null = null;
  let replaying: Promise<ReplayResult | null> | null = null;
  const listeners = new Set<() => void>();
  const syncedListeners = new Set<(result: ReplayResult) => void>();

  const set = (next: Partial<SyncState>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };

  async function refresh(): Promise<OfflineOp[]> {
    if (!store) return [];
    const ops = await store.listOps();
    set({
      pending: ops.filter((op) => op.status === 'pending').length,
      failed: ops.filter((op) => op.status === 'failed'),
      conflicts: ops.filter((op) => op.status === 'conflict'),
    });
    return ops;
  }

  async function changed() {
    await refresh();
    channel?.post();
  }

  async function current(): Promise<OfflineStore | null> {
    if (store) return store;
    return opening ?? null;
  }

  const sync = {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Called after a replay sent something (the app refreshes its reads). */
    onSynced(listener: (result: ReplayResult) => void) {
      syncedListeners.add(listener);
      return () => {
        syncedListeners.delete(listener);
      };
    },

    /** The session is confirmed for `userId`: open their storage and resume replay. */
    async attach(userId: string): Promise<void> {
      if (state.userId === userId && (store || opening)) {
        if (opening) await opening;
        if (state.paused) set({ paused: false });
        return;
      }
      await sync.detach();
      set({ ...EMPTY, userId });
      opening = deps.openStore(userId).then(
        (opened) => opened,
        () => null,
      );
      const opened = await opening;
      opening = null;
      if (state.userId !== userId) {
        opened?.close();
        return;
      }
      store = opened;
      channel = deps.channel?.(userId) ?? null;
      channel?.listen(() => void refresh());
      await refresh();
    },

    /** Closes the storage (it stays on the device): the session ended without a sign-out. */
    async detach(): Promise<void> {
      const s = await current();
      s?.close();
      channel?.close();
      store = null;
      channel = null;
      set(EMPTY);
    },

    /** Sign-out or account deletion: every queued write and snapshot of this user is deleted. */
    async wipe(): Promise<void> {
      const userId = state.userId;
      const s = await current();
      await s?.clear().catch(() => undefined);
      s?.close();
      channel?.post();
      channel?.close();
      store = null;
      channel = null;
      set(EMPTY);
      if (userId) await deps.destroyStore(userId).catch(() => undefined);
    },

    /** Empties the queue and the snapshots but keeps the user attached (Settings). */
    async clearData(): Promise<void> {
      const s = await current();
      if (!s) return;
      await s.clear();
      await changed();
    },

    isAttached: () => store !== null,

    /** Queues one write for the signed-in user; returns `null` when no storage is attached. */
    async enqueue<K extends OfflineOpType>(
      type: K,
      payload: OfflinePayloads[K],
      id: string = deps.newId(),
    ): Promise<OfflineOp | null> {
      const s = await current();
      const userId = state.userId;
      if (!s || !userId) return null;
      const op = await enqueue(s, { id, userId, type, payload }, deps.now());
      await changed();
      return op;
    },

    async pendingOps(): Promise<OfflineOp[]> {
      const s = await current();
      return s ? (await s.listOps()).filter((op) => op.status === 'pending') : [];
    },

    async saveSnapshot<T>(key: SnapshotKey, data: T): Promise<void> {
      const s = await current();
      await s?.putSnapshot({ key, data, savedAt: deps.now() });
    },

    async readSnapshot<T>(key: SnapshotKey): Promise<OfflineSnapshot<T> | undefined> {
      const s = await current();
      return s?.getSnapshot<T>(key);
    },

    /**
     * Replays the queue once (one tab at a time). `reset` makes every backoff due now — the
     * browser just came back online. Concurrent calls share one run.
     */
    replay(options: { reset?: boolean } = {}): Promise<ReplayResult | null> {
      if (replaying) return replaying;
      const run = async (): Promise<ReplayResult | null> => {
        const s = store;
        const userId = state.userId;
        if (!s || !userId || state.paused) return null;
        let result: ReplayResult | null = null;
        const body = async () => {
          if (options.reset) await resetBackoff(s);
          result = await replayQueue(s, deps.send, {
            userId,
            now: deps.now,
            random: deps.random,
          });
        };
        if (deps.withLock) await deps.withLock(`habit-offline-replay-${userId}`, body);
        else await body();
        if (store !== s) return result;
        const outcome = result as ReplayResult | null;
        if (outcome?.paused) set({ paused: true });
        await changed();
        if (outcome && (outcome.sent > 0 || outcome.failed > 0 || outcome.conflicts > 0)) {
          syncedListeners.forEach((listener) => listener(outcome));
        }
        return outcome;
      };
      replaying = run().finally(() => {
        replaying = null;
      });
      return replaying;
    },

    async retry(id: string): Promise<void> {
      const s = await current();
      if (!s) return;
      await retryOp(s, id);
      await changed();
      await sync.replay();
    },

    /**
     * Resolves a conflict (P8-03, ADR-0069): `keep` drops the change and keeps the server's
     * state; `apply` sends it again against the server's current version.
     */
    async resolve(id: string, choice: 'keep' | 'apply'): Promise<void> {
      const s = await current();
      if (!s) return;
      await resolveConflict(s, id, choice);
      await changed();
      if (choice === 'apply') await sync.replay();
    },

    async discard(id: string): Promise<void> {
      const s = await current();
      if (!s) return;
      await s.deleteOp(id);
      await changed();
    },
  };
  return sync;
}

export type OfflineSync = ReturnType<typeof createOfflineSync>;
