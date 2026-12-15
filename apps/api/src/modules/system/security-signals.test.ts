import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runWithRequestContext,
  signalDetailOf,
  SECURITY_SIGNAL_TYPES,
} from '../../common/index.js';
import type { PrismaService } from '../../database/index.js';
import {
  SECURITY_SIGNAL_MAX_BUCKETS,
  SECURITY_SIGNAL_PURGE_SCHEDULE,
  SECURITY_SIGNAL_RETENTION_DAYS,
  SecuritySignalsService,
} from './security-signals.service.js';

// Unit (backlog P10-13 part 1, ADR-0099): in-memory aggregation, bounded writes, address
// minimisation, failure tolerance and the retention purge of the security signal store.

function service(createMany = vi.fn().mockResolvedValue({ count: 1 })) {
  const findMany = vi.fn().mockResolvedValue([]);
  const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const prisma = {
    securitySignalEvent: { createMany, findMany, deleteMany },
  } as unknown as PrismaService;
  const svc = new SecuritySignalsService(prisma);
  let now = Date.UTC(2026, 11, 14, 12);
  svc.now = () => now;
  return { svc, createMany, findMany, deleteMany, advance: (ms: number) => (now += ms) };
}

const rows = (mock: ReturnType<typeof vi.fn>, call = 0) =>
  (mock.mock.calls[call]![0] as { data: Record<string, unknown>[] }).data;

describe('SecuritySignalsService (P10-13 part 1, ADR-0099)', () => {
  afterEach(() => vi.useRealTimers());

  it('counts signals per type, detail and network prefix and writes one row per bucket', async () => {
    const { svc, createMany, advance } = service();
    svc.record({ type: 'customer_sign_in_failed', ip: '203.0.113.7' });
    advance(1_000);
    svc.record({ type: 'customer_sign_in_failed', ip: '203.0.113.200' });
    svc.record({ type: 'rate_limited', detail: 'auth', ip: '2001:db8:1:2::5' });
    expect(svc.pending()).toBe(3);
    expect(createMany).not.toHaveBeenCalled(); // nothing on the request path
    await svc.flush();
    expect(createMany).toHaveBeenCalledTimes(1);
    const data = rows(createMany);
    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({
      type: 'customer_sign_in_failed',
      detail: null,
      ipPrefix: '203.0.113.0/24',
      count: 2,
    });
    expect((data[0]!.lastSeenAt as Date).getTime() - (data[0]!.windowStart as Date).getTime()).toBe(
      1_000,
    );
    expect(data[1]).toMatchObject({
      type: 'rate_limited',
      detail: 'auth',
      ipPrefix: '2001:db8:1::/48',
    });
    // Never a full address anywhere in what is written.
    expect(JSON.stringify(data)).not.toMatch(/203\.0\.113\.7|203\.0\.113\.200|2001:db8:1:2/);
    expect(svc.pending()).toBe(0);
  });

  it('uses the request context client when no address is passed', async () => {
    const { svc, createMany } = service();
    runWithRequestContext(
      { requestId: 'r1', client: { ip: '198.51.100.9', userAgent: null } },
      () => svc.record({ type: 'customer_suspended_sign_in' }),
    );
    svc.record({ type: 'customer_sign_in_locked' });
    await svc.flush();
    expect(rows(createMany).map((r) => r.ipPrefix)).toEqual(['198.51.100.0/24', null]);
  });

  it('bounds the buckets per window: extra prefixes are counted without one', async () => {
    const { svc, createMany } = service();
    const total = SECURITY_SIGNAL_MAX_BUCKETS + 50;
    for (let i = 0; i < total; i += 1) {
      svc.record({ type: 'customer_sign_in_failed', ip: `10.${Math.floor(i / 256)}.${i % 256}.1` });
    }
    expect(svc.pending()).toBe(total);
    await svc.flush();
    const data = rows(createMany);
    expect(data).toHaveLength(SECURITY_SIGNAL_MAX_BUCKETS + 1);
    expect(data.reduce((sum, r) => sum + (r.count as number), 0)).toBe(total);
    expect(data.find((r) => r.ipPrefix === null)!.count).toBe(50);
  });

  it('drops free text and unknown types; never throws', async () => {
    const { svc, createMany } = service();
    svc.record({ type: 'rate_limited', detail: 'user@example.com tried' });
    svc.record({ type: 'not_a_type' as never });
    expect(() => svc.record(null as never)).not.toThrow();
    await svc.flush();
    expect(rows(createMany)).toEqual([
      expect.objectContaining({ type: 'rate_limited', detail: null }),
    ]);
    expect(signalDetailOf('default,auth')).toBe('default,auth');
    expect(signalDetailOf('Bearer abc')).toBeNull();
  });

  it('flushes on its own after the interval, at most one write per window', async () => {
    vi.useFakeTimers();
    const { svc, createMany } = service();
    svc.record({ type: 'rate_limited', detail: 'default' });
    svc.record({ type: 'rate_limited', detail: 'default' });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(createMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(rows(createMany)[0]!.count).toBe(2);
  });

  it('a failing write drops that window and never throws', async () => {
    const { svc } = service(vi.fn().mockRejectedValue(new Error('db down')));
    svc.record({ type: 'customer_sign_in_failed' });
    await expect(svc.flush()).resolves.toBe(0);
    expect(svc.pending()).toBe(0);
  });

  it('purges rows older than the retention period in batches', async () => {
    const { svc, findMany, deleteMany } = service();
    findMany.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]).mockResolvedValueOnce([{ id: 'c' }]);
    deleteMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 1 });
    const now = Date.UTC(2026, 11, 14, 12);
    await expect(svc.purgeExpired(now, 2)).resolves.toBe(3);
    const where = findMany.mock.calls[0]![0].where;
    expect(where.windowStart.lt.getTime()).toBe(now - SECURITY_SIGNAL_RETENTION_DAYS * 86_400_000);
    expect(SECURITY_SIGNAL_RETENTION_DAYS).toBe(90);
    expect(SECURITY_SIGNAL_PURGE_SCHEDULE).toMatchObject({
      id: 'system.security-signals-purge-daily',
      cron: '50 23 * * *',
    });
    expect(SECURITY_SIGNAL_PURGE_SCHEDULE.job.queue).toBe('system');
  });

  it('the signal types match the migration CHECK', () => {
    expect([...SECURITY_SIGNAL_TYPES]).toEqual([
      'customer_sign_in_failed',
      'customer_sign_in_lockout',
      'customer_sign_in_locked',
      'customer_suspended_sign_in',
      'rate_limited',
    ]);
  });
});
