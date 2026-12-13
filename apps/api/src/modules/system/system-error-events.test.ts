import { describe, expect, it, vi } from 'vitest';
import type { ServerErrorEvent } from '../../common/index.js';
import type { PrismaService } from '../../database/index.js';
import {
  SYSTEM_ERROR_MAX_PER_MINUTE,
  SYSTEM_ERROR_RETENTION_DAYS,
  SystemErrorEventsService,
} from './system-error-events.service.js';

const EVENT: ServerErrorEvent = {
  requestId: 'req-0123456789abcdef',
  method: 'GET',
  route: '/api/v1/a',
  status: 500,
  code: 'INTERNAL_ERROR',
  errorClass: 'Error',
  errorCode: null,
};

function service(create = vi.fn().mockResolvedValue({})) {
  const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const prisma = { systemErrorEvent: { create, deleteMany } } as unknown as PrismaService;
  const svc = new SystemErrorEventsService(prisma);
  let now = Date.UTC(2026, 11, 14, 12);
  svc.now = () => now;
  return { svc, create, deleteMany, advance: (ms: number) => (now += ms), at: () => now };
}

describe('SystemErrorEventsService (P10-12 part 2, ADR-0093)', () => {
  it('stores the identifiers of an event', async () => {
    const { svc, create } = service();
    svc.record(EVENT);
    await svc.settled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data).toMatchObject({
      requestId: EVENT.requestId,
      route: '/api/v1/a',
      code: 'INTERNAL_ERROR',
    });
  });

  it('caps writes per minute and starts again in the next minute', async () => {
    const { svc, create, advance } = service();
    for (let i = 0; i < SYSTEM_ERROR_MAX_PER_MINUTE + 25; i += 1) {
      svc.record(EVENT);
      await svc.settled();
    }
    expect(create).toHaveBeenCalledTimes(SYSTEM_ERROR_MAX_PER_MINUTE);
    advance(60_000);
    svc.record(EVENT);
    await svc.settled();
    expect(create).toHaveBeenCalledTimes(SYSTEM_ERROR_MAX_PER_MINUTE + 1);
  });

  it('never throws when the database fails', async () => {
    const { svc } = service(vi.fn().mockRejectedValue(new Error('db down')));
    expect(() => svc.record(EVENT)).not.toThrow();
    await svc.settled();
  });

  it('prunes events past the retention at most once an hour', async () => {
    const { svc, deleteMany, advance, at } = service();
    svc.record(EVENT);
    await svc.settled();
    expect(deleteMany).toHaveBeenCalledTimes(1);
    const cutoff = deleteMany.mock.calls[0]![0].where.occurredAt.lt as Date;
    expect(at() - cutoff.getTime()).toBe(SYSTEM_ERROR_RETENTION_DAYS * 86_400_000);
    svc.record(EVENT);
    await svc.settled();
    expect(deleteMany).toHaveBeenCalledTimes(1);
    advance(60 * 60 * 1000);
    svc.record(EVENT);
    await svc.settled();
    expect(deleteMany).toHaveBeenCalledTimes(2);
  });
});
