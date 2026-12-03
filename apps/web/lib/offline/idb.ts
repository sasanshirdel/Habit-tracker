import {
  OFFLINE_DB_PREFIX,
  OFFLINE_DB_VERSION,
  QUEUE_STORE,
  SNAPSHOT_STORE,
  byQueueOrder,
  migrate,
  offlineDbName,
  type OfflineOp,
  type OfflineSnapshot,
  type OfflineStore,
  type SnapshotKey,
} from './store';

/**
 * The browser's {@link OfflineStore}: a small hand-written IndexedDB wrapper (no dependency,
 * ADR-0068). One database per user (`habit-offline-<userId>`), versioned by `MIGRATIONS`.
 * Exercised by the Playwright suite (`offline-queue.spec.ts`); the logic above it is unit-tested
 * against the in-memory store.
 */

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

export function indexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

export function openIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, OFFLINE_DB_VERSION);
    req.onupgradeneeded = (event) => migrate(req.result, event.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      // Another tab (a newer deploy) wants to upgrade: let it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

export async function createIdbStore(userId: string): Promise<OfflineStore> {
  const db = await openIdb(offlineDbName(userId));
  const write = async (store: string, run: (s: IDBObjectStore) => void) => {
    const tx = db.transaction(store, 'readwrite');
    run(tx.objectStore(store));
    await done(tx);
  };
  return {
    async listOps() {
      const tx = db.transaction(QUEUE_STORE, 'readonly');
      const all = await request(tx.objectStore(QUEUE_STORE).getAll() as IDBRequest<OfflineOp[]>);
      return all.sort(byQueueOrder);
    },
    putOp: (op) => write(QUEUE_STORE, (s) => void s.put(op)),
    deleteOp: (id) => write(QUEUE_STORE, (s) => void s.delete(id)),
    async getSnapshot<T>(key: SnapshotKey) {
      const tx = db.transaction(SNAPSHOT_STORE, 'readonly');
      const value = await request(
        tx.objectStore(SNAPSHOT_STORE).get(key) as IDBRequest<OfflineSnapshot<T> | undefined>,
      );
      return value ?? undefined;
    },
    putSnapshot: (snapshot) => write(SNAPSHOT_STORE, (s) => void s.put(snapshot)),
    async clear() {
      const tx = db.transaction([QUEUE_STORE, SNAPSHOT_STORE], 'readwrite');
      tx.objectStore(QUEUE_STORE).clear();
      tx.objectStore(SNAPSHOT_STORE).clear();
      await done(tx);
    },
    close: () => db.close(),
  };
}

export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    // Blocked or failed: best effort — the data was already cleared through the open store.
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

/** Deletes every offline database on this device except `keepUserId`'s (where listable). */
export async function deleteOtherUsersDbs(keepUserId: string | null): Promise<void> {
  if (!indexedDbAvailable() || typeof indexedDB.databases !== 'function') return;
  const keep = keepUserId === null ? null : offlineDbName(keepUserId);
  const all = await indexedDB.databases();
  await Promise.all(
    all
      .map((info) => info.name)
      .filter((name): name is string => !!name && name.startsWith(OFFLINE_DB_PREFIX))
      .filter((name) => name !== keep)
      .map(deleteIdb),
  );
}
