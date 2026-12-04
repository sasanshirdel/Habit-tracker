import type { HabitWeek, Task, TaskList } from '@habit/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  BACKOFF_MAX_MS,
  QueueFullError,
  backoffMs,
  classifyFailure,
  enqueue,
  replayQueue,
  resolveConflict,
  retryOp,
} from './queue';
import {
  habitWeekSnapshot,
  openTasksSnapshot,
  withPendingCheckIns,
  withPendingTaskStatus,
} from './snapshot';
import {
  MIGRATIONS,
  OFFLINE_DB_VERSION,
  QUEUE_STORE,
  SNAPSHOT_STORE,
  createMemoryStore,
  migrate,
  offlineDbName,
  type OfflineOp,
  type OfflineStore,
  type SchemaDb,
} from './store';
import { createOfflineSync } from './sync';

const USER = 'user-a';
const apiError = (status: number | undefined, code: string, details?: unknown) =>
  new ApiError(code as never, code, status === undefined ? {} : { status, details });

async function fill(store: OfflineStore, n: number, start = 1000) {
  for (let i = 0; i < n; i += 1) {
    await enqueue(
      store,
      { id: `op-${i}`, userId: USER, type: 'capture.create', payload: { text: `t${i}` } },
      start + i,
    );
  }
}

describe('classifyFailure', () => {
  it('pauses on 401, retries transient failures, fails other 4xx', () => {
    expect(classifyFailure(apiError(401, 'UNAUTHENTICATED'))).toBe('pause');
    expect(classifyFailure(apiError(undefined, 'NETWORK_ERROR'))).toBe('retry');
    expect(classifyFailure(apiError(undefined, 'TIMEOUT'))).toBe('retry');
    expect(classifyFailure(apiError(500, 'INTERNAL_ERROR'))).toBe('retry');
    expect(classifyFailure(apiError(503, 'SERVICE_UNAVAILABLE'))).toBe('retry');
    expect(classifyFailure(apiError(429, 'RATE_LIMITED'))).toBe('retry');
    expect(classifyFailure(apiError(408, 'BAD_REQUEST'))).toBe('retry');
    expect(classifyFailure(apiError(400, 'VALIDATION_FAILED'))).toBe('fail');
    expect(classifyFailure(apiError(404, 'NOT_FOUND'))).toBe('fail');
    // P9-02 (ADR-0075): a plan refusal is permanent — never retried with backoff.
    expect(classifyFailure(apiError(403, 'ENTITLEMENT_LIMIT'))).toBe('fail');
    expect(classifyFailure(apiError(403, 'ENTITLEMENT_REQUIRED'))).toBe('fail');
    expect(classifyFailure(apiError(409, 'VERSION_CONFLICT'))).toBe('fail');
    expect(classifyFailure(new TypeError('boom'))).toBe('retry');
  });
});

describe('backoffMs', () => {
  it('doubles per attempt with ±20 % jitter and a five-minute cap', () => {
    const mid = () => 0.5;
    expect(backoffMs(1, mid)).toBe(2000);
    expect(backoffMs(2, mid)).toBe(4000);
    expect(backoffMs(3, mid)).toBe(8000);
    expect(backoffMs(30, mid)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(1, () => 0)).toBe(1600);
    expect(backoffMs(1, () => 1)).toBe(2400);
  });
});

describe('enqueue', () => {
  it('stores a pending entry with every field and refuses past the cap', async () => {
    const store = createMemoryStore();
    const op = await enqueue(
      store,
      {
        id: 'a',
        userId: USER,
        type: 'habit.checkIn',
        payload: { habitId: 'h', date: '2026-12-03', action: 'set', value: 1 },
      },
      5,
    );
    expect(op).toMatchObject({
      id: 'a',
      userId: USER,
      type: 'habit.checkIn',
      createdAt: 5,
      attempts: 0,
      status: 'pending',
      lastError: null,
    });
    await fill(store, 2);
    await expect(
      enqueue(
        store,
        { id: 'x', userId: USER, type: 'capture.create', payload: { text: 'x' } },
        9,
        3,
      ),
    ).rejects.toBeInstanceOf(QueueFullError);
    expect(await store.listOps()).toHaveLength(3);
  });
});

describe('replayQueue', () => {
  const now = () => 10_000;

  it('sends oldest first and removes what succeeded', async () => {
    const store = createMemoryStore();
    // Same timestamp: insertion order (seq) decides.
    await fill(store, 3, 500);
    await enqueue(
      store,
      { id: 'same', userId: USER, type: 'capture.create', payload: { text: 's' } },
      500,
    );
    const sent: string[] = [];
    const result = await replayQueue(
      store,
      (op) => {
        sent.push(op.id);
        return Promise.resolve();
      },
      { userId: USER, now },
    );
    expect(sent).toEqual(['op-0', 'same', 'op-1', 'op-2']);
    expect(result).toEqual({ sent: 4, failed: 0, conflicts: 0, paused: false, waiting: 0 });
    expect(await store.listOps()).toEqual([]);
  });

  it('marks a refused (4xx) write failed and goes on with the next', async () => {
    const store = createMemoryStore();
    await fill(store, 3);
    const send = vi.fn((op: OfflineOp) =>
      op.id === 'op-1' ? Promise.reject(apiError(400, 'VALIDATION_FAILED')) : Promise.resolve(),
    );
    const result = await replayQueue(store, send, { userId: USER, now });
    expect(result).toMatchObject({ sent: 2, failed: 1 });
    const [left] = await store.listOps();
    expect(left).toMatchObject({
      id: 'op-1',
      status: 'failed',
      attempts: 1,
      lastError: 'VALIDATION_FAILED',
    });
    // Failed entries are skipped until retried; then they keep their place.
    send.mockClear();
    await replayQueue(store, send, { userId: USER, now });
    expect(send).not.toHaveBeenCalled();
    await retryOp(store, 'op-1');
    send.mockImplementation(() => Promise.resolve());
    await replayQueue(store, send, { userId: USER, now });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await store.listOps()).toEqual([]);
  });

  it('stops at a retryable failure (FIFO) and backs off', async () => {
    const store = createMemoryStore();
    await fill(store, 3);
    const send = vi.fn((op: OfflineOp) =>
      op.id === 'op-0' ? Promise.reject(apiError(503, 'SERVICE_UNAVAILABLE')) : Promise.resolve(),
    );
    const result = await replayQueue(store, send, { userId: USER, now, random: () => 0.5 });
    expect(result).toEqual({ sent: 0, failed: 0, conflicts: 0, paused: false, waiting: 3 });
    expect(send).toHaveBeenCalledTimes(1);
    const [head] = await store.listOps();
    expect(head).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'SERVICE_UNAVAILABLE',
      nextAttemptAt: 12_000,
    });
    // Before the backoff is over nothing is sent, after it the whole queue goes.
    send.mockClear();
    await replayQueue(store, send, { userId: USER, now: () => 11_999 });
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(() => Promise.resolve());
    expect(await replayQueue(store, send, { userId: USER, now: () => 12_000 })).toMatchObject({
      sent: 3,
    });
  });

  it('pauses on 401 and keeps everything', async () => {
    const store = createMemoryStore();
    await fill(store, 2);
    const result = await replayQueue(
      store,
      () => Promise.reject(apiError(401, 'UNAUTHENTICATED')),
      { userId: USER, now },
    );
    expect(result).toEqual({ sent: 0, failed: 0, conflicts: 0, paused: true, waiting: 2 });
    const ops = await store.listOps();
    expect(ops.map((op) => [op.status, op.attempts])).toEqual([
      ['pending', 0],
      ['pending', 0],
    ]);
  });

  it('never sends another user’s operations', async () => {
    const store = createMemoryStore();
    await enqueue(
      store,
      { id: 'b1', userId: 'user-b', type: 'capture.create', payload: { text: 'b' } },
      1,
    );
    const send = vi.fn(() => Promise.resolve());
    await replayQueue(store, send, { userId: USER, now });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('storage schema migrations', () => {
  function fakeDb(existing: string[] = []) {
    const stores = new Map<string, { keyPath: string; indexes: string[] }>(
      existing.map((name) => [name, { keyPath: 'id', indexes: [] }]),
    );
    const db: SchemaDb = {
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore(name, options) {
        if (stores.has(name)) throw new Error(`exists: ${name}`);
        const entry = { keyPath: options.keyPath, indexes: [] as string[] };
        stores.set(name, entry);
        return { createIndex: (index: string) => entry.indexes.push(index) };
      },
      deleteObjectStore: (name) => void stores.delete(name),
    };
    return { db, stores };
  }

  it('creates the queue (with its FIFO index) and the snapshots from scratch', () => {
    const { db, stores } = fakeDb();
    migrate(db, 0);
    expect(OFFLINE_DB_VERSION).toBe(MIGRATIONS.length);
    expect(stores.get(QUEUE_STORE)).toEqual({ keyPath: 'id', indexes: ['order'] });
    expect(stores.get(SNAPSHOT_STORE)).toEqual({ keyPath: 'key', indexes: [] });
  });

  it('is a no-op at the current version and tolerates stores that already exist', () => {
    const { db, stores } = fakeDb([QUEUE_STORE]);
    migrate(db, OFFLINE_DB_VERSION);
    expect([...stores.keys()]).toEqual([QUEUE_STORE]);
    migrate(db, 0);
    expect(stores.has(SNAPSHOT_STORE)).toBe(true);
  });

  it('refuses a version it has no migration for', () => {
    const { db } = fakeDb();
    expect(() => migrate(db, 0, OFFLINE_DB_VERSION + 1)).toThrow(/No offline storage migration/);
  });

  it('names one database per user', () => {
    expect(offlineDbName('u1')).toBe('habit-offline-u1');
    expect(offlineDbName('u1')).not.toBe(offlineDbName('u2'));
  });
});

// ── Snapshot read model ─────────────────────────────────────────────────────────────────────────

function week(today: string): HabitWeek {
  const day = (date: string) => ({
    date,
    status: 'due',
    scheduleState: 'due',
    timing: date < today ? 'past' : date === today ? 'today' : 'future',
    openUntil: null,
    versionId: 'v1',
    record: null,
    progress: null,
    period: null,
  });
  return {
    today,
    from: '2026-11-30',
    to: '2026-12-06',
    habits: [
      {
        habit: { id: 'h1', type: 'binary', name: 'Walk', description: 'private why' },
        versions: [{ id: 'v1', target: null }],
        days: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map(day),
        recordVersions: [null, null, null, null],
        periods: [],
      },
    ],
  } as unknown as HabitWeek;
}

describe('snapshot read model', () => {
  it('keeps only the current week, without habit descriptions', () => {
    const snap = habitWeekSnapshot(week('2026-12-03'))!;
    expect(snap.habits[0]!.habit.description).toBeNull();
    expect(snap.habits[0]!.habit.name).toBe('Walk');
    expect(habitWeekSnapshot(week('2026-12-10'))).toBeNull();
  });

  it('keeps open tasks only, without notes', () => {
    const task = (id: string, status: string) =>
      ({ id, status, title: id, notes: 'secret' }) as unknown as Task;
    const list: TaskList = {
      truncated: false,
      data: [
        task('a', 'todo'),
        task('b', 'completed'),
        task('c', 'in_progress'),
        task('d', 'cancelled'),
      ],
    };
    const snap = openTasksSnapshot(list);
    expect(snap.data.map((t) => t.id)).toEqual(['a', 'c']);
    expect(snap.data.every((t) => t.notes === null)).toBe(true);
  });

  it('shows queued writes on top of the snapshot', async () => {
    const store = createMemoryStore();
    const check = await enqueue(
      store,
      {
        id: 'c',
        userId: USER,
        type: 'habit.checkIn',
        payload: { habitId: 'h1', date: '2026-12-03', action: 'set', value: 1 },
      },
      1,
    );
    const move = await enqueue(
      store,
      {
        id: 'm',
        userId: USER,
        type: 'task.setStatus',
        payload: { taskId: 'a', status: 'completed' },
      },
      2,
    );
    const w = withPendingCheckIns(week('2026-12-03'), [check, move]);
    expect(w.habits[0]!.days[3]).toMatchObject({ status: 'completed', record: { value: 1 } });
    const list = withPendingTaskStatus(
      { truncated: false, data: [{ id: 'a', status: 'todo' } as unknown as Task] },
      [check, move],
    );
    expect(list.data[0]!.status).toBe('completed');
    // A failed write is not shown as done.
    const failed = { ...check, status: 'failed' as const };
    expect(withPendingCheckIns(week('2026-12-03'), [failed]).habits[0]!.days[3]!.record).toBeNull();
  });
});

// ── Sync manager ────────────────────────────────────────────────────────────────────────────────

function harness(send: (op: OfflineOp) => Promise<unknown> = () => Promise.resolve()) {
  const stores = new Map<string, OfflineStore>();
  const destroyed: string[] = [];
  let n = 0;
  const lockHeld = { value: false };
  const sync = createOfflineSync({
    openStore: (userId) => {
      if (!stores.has(userId)) stores.set(userId, createMemoryStore());
      return Promise.resolve(stores.get(userId)!);
    },
    destroyStore: (userId) => {
      destroyed.push(userId);
      stores.delete(userId);
      return Promise.resolve();
    },
    send,
    newId: () => `id-${(n += 1)}`,
    now: () => 1_000 + n,
    random: () => 0.5,
    withLock: async (_name, fn) => {
      if (lockHeld.value) return; // another tab replays
      await fn();
    },
  });
  return { sync, stores, destroyed, lockHeld };
}

describe('offline sync manager', () => {
  it('scopes the queue to the signed-in user', async () => {
    const { sync } = harness();
    await sync.attach('user-a');
    await sync.enqueue('capture.create', { text: 'a' });
    expect(sync.getState()).toMatchObject({ userId: 'user-a', pending: 1 });
    await sync.attach('user-b');
    expect(sync.getState()).toMatchObject({ userId: 'user-b', pending: 0 });
    await sync.attach('user-a');
    expect(sync.getState().pending).toBe(1);
  });

  it('wipes the user’s storage on sign-out', async () => {
    const { sync, stores, destroyed } = harness();
    await sync.attach(USER);
    await sync.enqueue('capture.create', { text: 'a' });
    await sync.saveSnapshot('tasks.open', { data: [] });
    await sync.wipe();
    expect(destroyed).toEqual([USER]);
    expect(stores.has(USER)).toBe(false);
    expect(sync.getState()).toEqual({
      userId: null,
      pending: 0,
      failed: [],
      conflicts: [],
      paused: false,
    });
    expect(sync.isAttached()).toBe(false);
    // Nothing is queued without a user.
    expect(await sync.enqueue('capture.create', { text: 'b' })).toBeNull();
  });

  it('replays, reports refused writes, and lets the user retry or discard them', async () => {
    let refuse = true;
    const { sync } = harness((op) =>
      op.type === 'task.setStatus' && refuse
        ? Promise.reject(apiError(404, 'NOT_FOUND'))
        : Promise.resolve(),
    );
    const synced = vi.fn();
    sync.onSynced(synced);
    await sync.attach(USER);
    await sync.enqueue('capture.create', { text: 'a' });
    await sync.enqueue('task.setStatus', { taskId: 't', status: 'completed' });
    await sync.replay();
    expect(sync.getState().pending).toBe(0);
    expect(sync.getState().failed.map((op) => op.lastError)).toEqual(['NOT_FOUND']);
    expect(synced).toHaveBeenCalledWith({
      sent: 1,
      failed: 1,
      conflicts: 0,
      paused: false,
      waiting: 0,
    });
    refuse = false;
    await sync.retry(sync.getState().failed[0]!.id);
    expect(sync.getState().failed).toEqual([]);
    await sync.enqueue('task.setStatus', { taskId: 't', status: 'todo' });
    refuse = true;
    await sync.replay();
    await sync.discard(sync.getState().failed[0]!.id);
    expect(sync.getState()).toMatchObject({ pending: 0, failed: [] });
  });

  it('pauses on 401 until the session is confirmed again', async () => {
    let status = 401;
    const { sync } = harness(() =>
      status === 401 ? Promise.reject(apiError(401, 'UNAUTHENTICATED')) : Promise.resolve(),
    );
    await sync.attach(USER);
    await sync.enqueue('capture.create', { text: 'a' });
    await sync.replay();
    expect(sync.getState()).toMatchObject({ paused: true, pending: 1 });
    status = 200;
    expect(await sync.replay()).toBeNull(); // still paused
    await sync.attach(USER); // signed in again
    await sync.replay();
    expect(sync.getState()).toMatchObject({ paused: false, pending: 0 });
  });

  it('skips replay while another tab holds the lock, and shares one run per tab', async () => {
    const send = vi.fn(() => Promise.resolve());
    const { sync, lockHeld } = harness(send);
    await sync.attach(USER);
    await sync.enqueue('capture.create', { text: 'a' });
    lockHeld.value = true;
    await sync.replay();
    expect(send).not.toHaveBeenCalled();
    lockHeld.value = false;
    await Promise.all([sync.replay(), sync.replay()]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('clears the queue and snapshots on request, keeping the user attached', async () => {
    const { sync } = harness();
    await sync.attach(USER);
    await sync.enqueue('capture.create', { text: 'a' });
    await sync.saveSnapshot('habits.week', { x: 1 });
    await sync.clearData();
    expect(sync.getState()).toMatchObject({ userId: USER, pending: 0 });
    expect(await sync.readSnapshot('habits.week')).toBeUndefined();
  });

  it('saves and reads snapshots with their time', async () => {
    const { sync } = harness();
    await sync.attach(USER);
    await sync.saveSnapshot('tasks.open', { truncated: false, data: [] });
    const snap = await sync.readSnapshot('tasks.open');
    expect(snap).toMatchObject({ key: 'tasks.open', data: { truncated: false, data: [] } });
    expect(typeof snap?.savedAt).toBe('number');
  });
});

describe('task conflicts (P8-03, ADR-0069)', () => {
  const now = () => 5_000;
  const queueStatus = (store: OfflineStore, id: string, status: string, expectedVersion: number) =>
    enqueue(
      store,
      {
        id,
        userId: USER,
        type: 'task.setStatus',
        payload: { taskId: 't1', status, expectedVersion },
      },
      now(),
    );
  const conflict409 = (version: number, status: string) =>
    apiError(409, 'VERSION_CONFLICT', {
      currentVersion: version,
      current: { id: 't1', version, status, title: 'Write report', notes: 'secret' },
    });

  it('retries a request the server is still running (409 operation_in_progress)', () => {
    expect(classifyFailure(apiError(409, 'CONFLICT', { reason: 'operation_in_progress' }))).toBe(
      'retry',
    );
    expect(classifyFailure(apiError(409, 'CONFLICT', { reason: 'inbox_limit' }))).toBe('fail');
  });

  it('marks a stale task change as a conflict with the server state (no notes) and goes on', async () => {
    const store = createMemoryStore();
    await queueStatus(store, 'c1', 'done', 3);
    await enqueue(
      store,
      { id: 'cap', userId: USER, type: 'capture.create', payload: { text: 'x' } },
      now(),
    );
    const send = vi.fn((op: OfflineOp) =>
      op.type === 'task.setStatus'
        ? Promise.reject(conflict409(5, 'in_progress'))
        : Promise.resolve(),
    );
    const result = await replayQueue(store, send, { userId: USER, now });
    expect(result).toEqual({ sent: 1, failed: 0, conflicts: 1, paused: false, waiting: 0 });
    const [left] = await store.listOps();
    expect(left).toMatchObject({
      id: 'c1',
      status: 'conflict',
      lastError: 'VERSION_CONFLICT',
      conflict: { version: 5, status: 'in_progress', title: 'Write report' },
    });
    expect(JSON.stringify(left)).not.toContain('secret');
    // A conflict is never sent again on its own.
    send.mockClear();
    await replayQueue(store, send, { userId: USER, now });
    expect(send).not.toHaveBeenCalled();
  });

  it('"Keep server" drops the change; "Apply mine" resends it against the current version', async () => {
    const store = createMemoryStore();
    await queueStatus(store, 'c1', 'done', 3);
    await replayQueue(store, () => Promise.reject(conflict409(5, 'in_progress')), {
      userId: USER,
      now,
    });
    await resolveConflict(store, 'c1', 'apply');
    const [again] = await store.listOps();
    expect(again).toMatchObject({ status: 'pending', conflict: null });
    expect(again?.payload).toEqual({ taskId: 't1', status: 'done', expectedVersion: 5 });
    const sent: unknown[] = [];
    await replayQueue(
      store,
      (op) => {
        sent.push(op.payload);
        return Promise.resolve({ version: 6 });
      },
      { userId: USER, now },
    );
    expect(sent).toEqual([{ taskId: 't1', status: 'done', expectedVersion: 5 }]);
    expect(await store.listOps()).toEqual([]);

    await queueStatus(store, 'c2', 'todo', 6);
    await replayQueue(store, () => Promise.reject(conflict409(7, 'done')), { userId: USER, now });
    await resolveConflict(store, 'c2', 'keep');
    expect(await store.listOps()).toEqual([]);
  });

  it('moves later changes of the same task onto the version its own earlier change produced', async () => {
    const store = createMemoryStore();
    await queueStatus(store, 'a', 'in_progress', 3);
    await queueStatus(store, 'b', 'done', 3);
    const versions: unknown[] = [];
    let version = 3;
    const result = await replayQueue(
      store,
      (op) => {
        if (op.type !== 'task.setStatus') return Promise.resolve();
        versions.push(op.payload.expectedVersion);
        if (op.payload.expectedVersion !== version)
          return Promise.reject(conflict409(version, 'x'));
        version += 1;
        return Promise.resolve({ version });
      },
      { userId: USER, now },
    );
    expect(versions).toEqual([3, 4]);
    expect(result).toMatchObject({ sent: 2, conflicts: 0 });
  });

  it('lists conflicts in the sync state and resolves them', async () => {
    const store = createMemoryStore();
    const send = vi.fn(() => Promise.reject(conflict409(5, 'in_progress')));
    const sync = createOfflineSync({
      openStore: () => Promise.resolve(store),
      destroyStore: () => Promise.resolve(),
      send,
      newId: () => 'id-1',
      now,
    });
    await sync.attach(USER);
    await sync.enqueue('task.setStatus', { taskId: 't1', status: 'done', expectedVersion: 3 });
    const synced = vi.fn();
    sync.onSynced(synced);
    await sync.replay();
    expect(synced).toHaveBeenCalledWith(expect.objectContaining({ conflicts: 1 }));
    expect(sync.getState()).toMatchObject({ pending: 0, failed: [] });
    expect(sync.getState().conflicts.map((op) => op.id)).toEqual(['id-1']);
    await sync.resolve('id-1', 'keep');
    expect(sync.getState().conflicts).toEqual([]);
  });
});
