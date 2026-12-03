import { HttpStatus } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiException } from '../../common/errors/api-exception.js';
import { IDEMPOTENCY_PURGE_SCHEDULE, SYNC_SCHEDULES } from './idempotency-purge.js';
import { handleIdempotent, type IdempotencyStorePort } from './idempotency.interceptor.js';
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  canonicalJson,
  decide,
  readOperationId,
  requestHash,
  type IdempotencyRecordView,
} from './idempotency.js';
import type { ClaimResult } from './idempotency.store.js';

const KEY = '0190a000-0000-7000-8000-000000000001';

describe('readOperationId (P8-03, ADR-0069)', () => {
  it('reads X-Operation-Id or Idempotency-Key', () => {
    expect(readOperationId({})).toEqual({ kind: 'none' });
    expect(readOperationId({ 'x-operation-id': KEY })).toEqual({ kind: 'key', key: KEY });
    expect(readOperationId({ 'idempotency-key': KEY })).toEqual({ kind: 'key', key: KEY });
    expect(readOperationId({ 'x-operation-id': KEY, 'idempotency-key': KEY })).toEqual({
      kind: 'key',
      key: KEY,
    });
  });

  it('refuses malformed ids and two different ids', () => {
    expect(readOperationId({ 'x-operation-id': '' })).toEqual({ kind: 'invalid' });
    expect(readOperationId({ 'x-operation-id': 'short' })).toEqual({ kind: 'invalid' });
    expect(readOperationId({ 'x-operation-id': 'has space in it' })).toEqual({ kind: 'invalid' });
    expect(readOperationId({ 'x-operation-id': 'a'.repeat(129) })).toEqual({ kind: 'invalid' });
    expect(readOperationId({ 'x-operation-id': KEY, 'idempotency-key': `${KEY}x` })).toEqual({
      kind: 'invalid',
    });
  });
});

describe('request fingerprint', () => {
  it('ignores key order and undefined fields', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }], u: undefined })).toBe(
      '{"a":[{"c":3,"d":2}],"b":1}',
    );
    expect(requestHash('patch', '/api/v1/tasks/1', { status: 'done', expectedVersion: 2 })).toBe(
      requestHash('PATCH', '/api/v1/tasks/1', { expectedVersion: 2, status: 'done' }),
    );
  });

  it('changes with the method, the path or the body', () => {
    const base = requestHash('PATCH', '/api/v1/tasks/1', { status: 'done' });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(requestHash('POST', '/api/v1/tasks/1', { status: 'done' })).not.toBe(base);
    expect(requestHash('PATCH', '/api/v1/tasks/2', { status: 'done' })).not.toBe(base);
    expect(requestHash('PATCH', '/api/v1/tasks/1', { status: 'todo' })).not.toBe(base);
    expect(requestHash('PATCH', '/api/v1/tasks/1', undefined)).toBe(
      requestHash('PATCH', '/api/v1/tasks/1', null),
    );
  });
});

describe('decide', () => {
  const now = new Date('2026-12-21T09:00:00Z');
  const record = (over: Partial<IdempotencyRecordView> = {}): IdempotencyRecordView => ({
    requestHash: 'h',
    status: 'completed',
    responseStatus: 201,
    responseBody: { id: 'x' },
    createdAt: new Date(now.getTime() - 1000),
    expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    ...over,
  });

  it('replays a finished request with the same fingerprint', () => {
    expect(decide(record(), 'h', now)).toEqual({ kind: 'replay', status: 201, body: { id: 'x' } });
  });

  it('refuses a different request under the same id', () => {
    expect(decide(record(), 'other', now)).toEqual({ kind: 'mismatch' });
  });

  it('reports a request still running, and takes over an abandoned one', () => {
    const running = record({ status: 'in_progress', responseStatus: null, responseBody: null });
    expect(decide(running, 'h', now)).toEqual({ kind: 'in_progress' });
    const abandoned = { ...running, createdAt: new Date(now.getTime() - IDEMPOTENCY_STALE_MS - 1) };
    expect(decide(abandoned, 'h', now)).toEqual({ kind: 'take_over' });
  });

  it('forgets an expired record, whatever it held', () => {
    expect(decide(record({ expiresAt: now }), 'other', now)).toEqual({ kind: 'take_over' });
  });

  it('keeps ids for 7 days', () => {
    expect(IDEMPOTENCY_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe('handleIdempotent (interceptor states)', () => {
  function setup(claim: ClaimResult, handler = () => of<unknown>({ id: 'new' })) {
    const store = {
      claim: vi.fn(() => Promise.resolve(claim)),
      complete: vi.fn(() => Promise.resolve()),
      release: vi.fn(() => Promise.resolve()),
    } satisfies IdempotencyStorePort;
    const res = { status: 201, replayed: false };
    const next = { handle: vi.fn(handler) };
    const call = {
      userId: 'u1',
      key: KEY,
      method: 'POST',
      route: 'POST /api/v1/captures',
      hash: 'h',
      setStatus: (s: number) => {
        res.status = s;
      },
      setReplayed: () => {
        res.replayed = true;
      },
      currentStatus: () => res.status,
      next,
    };
    return { store, res, next, call };
  }

  it('first attempt: runs the handler once and stores its response', async () => {
    const { store, res, next, call } = setup({ kind: 'claimed', id: 'r1' });
    const body = await lastValueFrom(await handleIdempotent(store, call));
    expect(body).toEqual({ id: 'new' });
    expect(next.handle).toHaveBeenCalledOnce();
    expect(store.complete).toHaveBeenCalledWith('r1', 'u1', 201, { id: 'new' });
    expect(res.replayed).toBe(false);
  });

  it('retry: replays the stored response without running the handler', async () => {
    const { res, next, call, store } = setup({ kind: 'replay', status: 201, body: { id: 'old' } });
    const body = await lastValueFrom(await handleIdempotent(store, call));
    expect(body).toEqual({ id: 'old' });
    expect(next.handle).not.toHaveBeenCalled();
    expect(res).toEqual({ status: 201, replayed: true });
  });

  it('a stored empty body (204) replays as no body', async () => {
    const { call, store, res } = setup({ kind: 'replay', status: 204, body: null });
    expect(await lastValueFrom(await handleIdempotent(store, call))).toBeUndefined();
    expect(res.status).toBe(204);
  });

  it('same id, different request: 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const { call, store, next } = setup({ kind: 'mismatch' });
    const error = await handleIdempotent(store, call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((error as ApiException).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('same id while the first still runs: 409 CONFLICT operation_in_progress', async () => {
    const { call, store } = setup({ kind: 'in_progress' });
    const error = (await handleIdempotent(store, call).catch((e: unknown) => e)) as ApiException;
    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.code).toBe('CONFLICT');
    expect(error.details).toEqual({ reason: 'operation_in_progress' });
  });

  it('a failed handler releases the claim and rethrows (errors are never stored)', async () => {
    const boom = new ApiException(HttpStatus.CONFLICT, 'VERSION_CONFLICT', 'stale');
    const { call, store } = setup({ kind: 'claimed', id: 'r2' }, () => throwError(() => boom));
    await expect(lastValueFrom(await handleIdempotent(store, call))).rejects.toBe(boom);
    expect(store.release).toHaveBeenCalledWith('r2', 'u1');
    expect(store.complete).not.toHaveBeenCalled();
  });
});

describe('idempotency purge schedule', () => {
  it('runs hourly at minute 25 (no other hourly job then)', () => {
    expect(IDEMPOTENCY_PURGE_SCHEDULE.cron).toBe('25 * * * *');
    expect(SYNC_SCHEDULES).toEqual([IDEMPOTENCY_PURGE_SCHEDULE]);
  });
});
