/**
 * Device storage of the offline layer (backlog P8-02, ADR-0068): the operation queue and the
 * snapshot read model of one signed-in user. The app talks to this interface only; the browser
 * implementation is IndexedDB (`idb.ts`), unit tests use {@link createMemoryStore}.
 */

/** The writes the queue can hold (ADR-0068 §2). */
export type OfflineOpType = 'habit.checkIn' | 'task.setStatus' | 'capture.create';

export interface HabitCheckInPayload {
  habitId: string;
  /** The local date (YYYY-MM-DD). */
  date: string;
  action: 'set' | 'skip' | 'clear';
  value?: number;
}

export interface TaskStatusPayload {
  taskId: string;
  status: string;
  /**
   * The task `version` the change was made against (P8-03, ADR-0069): the server refuses it with
   * 409 `VERSION_CONFLICT` if the task changed elsewhere meanwhile. Absent on writes queued before
   * P8-03 (last write wins for those).
   */
  expectedVersion?: number;
}

export interface CaptureCreatePayload {
  text: string;
}

export interface OfflinePayloads {
  'habit.checkIn': HabitCheckInPayload;
  'task.setStatus': TaskStatusPayload;
  'capture.create': CaptureCreatePayload;
}

/**
 * `pending`: waits to be sent; `failed`: refused by the server (Retry / Discard); `conflict`: the
 * record changed elsewhere (P8-03, ADR-0069) — the user keeps the server's state or applies theirs.
 */
export type OfflineOpStatus = 'pending' | 'failed' | 'conflict';

/** What the server holds now, for a `conflict` (only what the UI shows; never notes). */
export interface OfflineConflict {
  version: number;
  status: string;
  title: string;
}

/** One queued write. `id` is the client operation id sent with every attempt. */
export type OfflineOp = {
  [K in OfflineOpType]: {
    id: string;
    userId: string;
    type: K;
    payload: OfflinePayloads[K];
    /** Epoch ms; the queue replays in this order (FIFO), ties broken by `seq`. */
    createdAt: number;
    seq: number;
    attempts: number;
    status: OfflineOpStatus;
    /** The error code of the last failed attempt (`NETWORK_ERROR`, `VALIDATION_FAILED`, …). */
    lastError: string | null;
    /** Epoch ms before which a retry waits (backoff); 0 = now. */
    nextAttemptAt: number;
    /** Set while `status` is `conflict` (P8-03). */
    conflict?: OfflineConflict | null;
  };
}[OfflineOpType];

/** One saved read (ADR-0068 §3): what a screen shows while the API cannot be reached. */
export interface OfflineSnapshot<T = unknown> {
  key: SnapshotKey;
  savedAt: number;
  data: T;
}

export type SnapshotKey = 'habits.week' | 'tasks.open';

export interface OfflineStore {
  listOps(): Promise<OfflineOp[]>;
  putOp(op: OfflineOp): Promise<void>;
  deleteOp(id: string): Promise<void>;
  getSnapshot<T>(key: SnapshotKey): Promise<OfflineSnapshot<T> | undefined>;
  putSnapshot<T>(snapshot: OfflineSnapshot<T>): Promise<void>;
  /** Empties every object store (the database itself stays). */
  clear(): Promise<void>;
  close(): void;
}

/** Sorts operations into replay order. */
export function byQueueOrder(a: OfflineOp, b: OfflineOp): number {
  return a.createdAt - b.createdAt || a.seq - b.seq;
}

// ── Schema and migrations ───────────────────────────────────────────────────────────────────────

export const OFFLINE_DB_PREFIX = 'habit-offline-';

/** One database per user: nothing of one account is ever read while another is signed in. */
export function offlineDbName(userId: string): string {
  return `${OFFLINE_DB_PREFIX}${userId}`;
}

export const QUEUE_STORE = 'queue';
export const SNAPSHOT_STORE = 'snapshots';

/** What a migration may touch: the subset of `IDBDatabase` / `IDBObjectStore` used here. */
export interface SchemaDb {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options: { keyPath: string }): SchemaStore;
  deleteObjectStore(name: string): void;
}
export interface SchemaStore {
  createIndex(name: string, keyPath: string | string[], options?: { unique?: boolean }): unknown;
}

/**
 * `MIGRATIONS[n]` upgrades a database from version `n` to `n + 1`. Append only: a shipped
 * migration never changes (browsers keep their databases across deploys).
 */
export const MIGRATIONS: readonly ((db: SchemaDb) => void)[] = [
  // 0 → 1 (P8-02): the queue (FIFO index) and the snapshots.
  (db) => {
    if (!db.objectStoreNames.contains(QUEUE_STORE)) {
      db.createObjectStore(QUEUE_STORE, { keyPath: 'id' }).createIndex('order', [
        'createdAt',
        'seq',
      ]);
    }
    if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
      db.createObjectStore(SNAPSHOT_STORE, { keyPath: 'key' });
    }
  },
];

export const OFFLINE_DB_VERSION = MIGRATIONS.length;

/** Runs the migrations from `oldVersion` up to `newVersion` (inside `onupgradeneeded`). */
export function migrate(db: SchemaDb, oldVersion: number, newVersion = OFFLINE_DB_VERSION): void {
  for (let version = oldVersion; version < newVersion; version += 1) {
    const step = MIGRATIONS[version];
    if (!step) throw new Error(`No offline storage migration from version ${version}`);
    step(db);
  }
}

// ── In-memory implementation (unit tests, and browsers without IndexedDB) ───────────────────────

export function createMemoryStore(): OfflineStore {
  const ops = new Map<string, OfflineOp>();
  const snapshots = new Map<SnapshotKey, OfflineSnapshot>();
  const copy = <T>(value: T): T => structuredClone(value);
  return {
    listOps: () => Promise.resolve([...ops.values()].map(copy).sort(byQueueOrder)),
    putOp: (op) => {
      ops.set(op.id, copy(op));
      return Promise.resolve();
    },
    deleteOp: (id) => {
      ops.delete(id);
      return Promise.resolve();
    },
    getSnapshot: <T>(key: SnapshotKey) =>
      Promise.resolve(
        snapshots.has(key) ? (copy(snapshots.get(key)) as OfflineSnapshot<T>) : undefined,
      ),
    putSnapshot: (snapshot) => {
      snapshots.set(snapshot.key, copy(snapshot));
      return Promise.resolve();
    },
    clear: () => {
      ops.clear();
      snapshots.clear();
      return Promise.resolve();
    },
    close: () => undefined,
  };
}
