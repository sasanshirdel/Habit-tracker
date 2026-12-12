import 'reflect-metadata';
import { Controller, Get, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  SYSTEM_MODULE_KEYS,
  type SystemModuleKey,
  type SystemStatusResponse,
} from '@habit/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  AvailableDuringMaintenance,
  RequiresModule,
  isMaintenanceExempt,
  routeSystemModule,
} from '../../common/system/index.js';
import {
  adminMaintenanceBodySchema,
  adminSystemModuleParamSchema,
} from '../admin/admin-system.schemas.js';
import { AdminController } from '../admin/admin-controller.decorator.js';
import { SystemAvailabilityGuard } from './system-availability.guard.js';
import {
  MAINTENANCE_OFF,
  availabilityDecision,
  buildSnapshot,
  decodeSnapshot,
  defaultSnapshot,
  encodeSnapshot,
  toStatusResponse,
  type SystemSnapshot,
} from './system-status.js';
import type { SystemStatusService } from './system-status.service.js';
import { systemStatusResponseSchema } from './system.schemas.js';

// Unit (backlog P10-12 part 1, ADR-0091): the module registry as the API applies it, the cache
// encoding, the availability decision and the global guard — without a database or Redis.

const ON = {
  enabled: true,
  messageEn: 'Back soon',
  messageFa: 'به‌زودی برمی‌گردیم',
  retryAfterSeconds: 600,
  startedAt: '2027-01-14T09:00:00.000Z',
} as const;

describe('snapshot', () => {
  it('defaults: every module on, maintenance off', () => {
    const snapshot = defaultSnapshot();
    for (const key of SYSTEM_MODULE_KEYS) expect(snapshot.modules[key]).toBe(true);
    expect(snapshot.maintenance).toEqual(MAINTENANCE_OFF);
  });

  it('applies stored switches of optional modules only; core and unknown rows are ignored', () => {
    const snapshot = buildSnapshot(
      [
        { key: 'ai_coach', enabled: false },
        { key: 'tasks', enabled: true },
        { key: 'habits', enabled: false },
        { key: 'reminders', enabled: false },
        { key: 'teleport', enabled: false },
        { key: '__proto__', enabled: false },
      ],
      MAINTENANCE_OFF,
    );
    expect(snapshot.modules.ai_coach).toBe(false);
    expect(snapshot.modules.tasks).toBe(true);
    expect(snapshot.modules.habits).toBe(true);
    expect(snapshot.modules.reminders).toBe(true);
    expect(Object.keys(snapshot.modules)).toEqual(SYSTEM_MODULE_KEYS);
  });

  it('a switched-off maintenance row carries no notice', () => {
    const snapshot = buildSnapshot([], { ...ON, enabled: false });
    expect(snapshot.maintenance).toEqual(MAINTENANCE_OFF);
  });

  it('round-trips through the cache encoding; anything else is a miss', () => {
    const snapshot = buildSnapshot([{ key: 'journal', enabled: false }], ON);
    expect(decodeSnapshot(encodeSnapshot(snapshot))).toEqual(snapshot);
    expect(decodeSnapshot(null)).toBeNull();
    expect(decodeSnapshot('not json')).toBeNull();
    expect(
      decodeSnapshot(JSON.stringify({ v: 2, modules: {}, maintenance: MAINTENANCE_OFF })),
    ).toBeNull();
    expect(
      decodeSnapshot(
        JSON.stringify({ v: 1, modules: {}, maintenance: { ...ON, retryAfterSeconds: 5 } }),
      ),
    ).toBeNull();
    // A cached value cannot switch a core module off either.
    const forged = JSON.stringify({
      v: 1,
      modules: { habits: false },
      maintenance: MAINTENANCE_OFF,
    });
    expect(decodeSnapshot(forged)?.modules.habits).toBe(true);
  });
});

describe('public status', () => {
  it('matches the shared type and the published schema', () => {
    expectTypeOf<
      z.output<typeof systemStatusResponseSchema>
    >().toEqualTypeOf<SystemStatusResponse>();
    const off = toStatusResponse(defaultSnapshot());
    expect(systemStatusResponseSchema.parse(off)).toEqual(off);
    expect(off.maintenance).toEqual({
      active: false,
      message: null,
      retryAfterSeconds: null,
      since: null,
    });
    const on = toStatusResponse(buildSnapshot([{ key: 'focus', enabled: false }], ON));
    expect(systemStatusResponseSchema.parse(on)).toEqual(on);
    expect(on).toEqual({
      maintenance: {
        active: true,
        message: { en: ON.messageEn, fa: ON.messageFa },
        retryAfterSeconds: 600,
        since: ON.startedAt,
      },
      modules: expect.objectContaining({ focus: false, habits: true, goals: true }),
    });
    const bare = toStatusResponse(
      buildSnapshot([], { ...ON, messageEn: null, messageFa: null, retryAfterSeconds: null }),
    );
    expect(bare.maintenance.message).toBeNull();
  });
});

describe('availabilityDecision', () => {
  const off = buildSnapshot([{ key: 'goals', enabled: false }], MAINTENANCE_OFF);
  const maint = buildSnapshot([{ key: 'goals', enabled: false }], ON);

  it('allows core and enabled routes', () => {
    expect(availabilityDecision(off, { module: null, maintenanceExempt: false })).toEqual({
      kind: 'allow',
    });
    expect(availabilityDecision(off, { module: 'tasks', maintenanceExempt: false }).kind).toBe(
      'allow',
    );
  });

  it('refuses a switched-off module, also on a maintenance-exempt route', () => {
    expect(availabilityDecision(off, { module: 'goals', maintenanceExempt: false })).toEqual({
      kind: 'module_off',
      module: 'goals',
    });
    expect(availabilityDecision(off, { module: 'goals', maintenanceExempt: true }).kind).toBe(
      'module_off',
    );
  });

  it('maintenance wins over everything but exempt routes', () => {
    expect(availabilityDecision(maint, { module: null, maintenanceExempt: false })).toEqual({
      kind: 'maintenance',
      details: { message: { en: ON.messageEn, fa: ON.messageFa }, retryAfterSeconds: 600 },
    });
    expect(availabilityDecision(maint, { module: 'goals', maintenanceExempt: false }).kind).toBe(
      'maintenance',
    );
    expect(availabilityDecision(maint, { module: null, maintenanceExempt: true }).kind).toBe(
      'allow',
    );
  });
});

@RequiresModule('journal')
@Controller('journal-test')
class JournalLike {
  @Get()
  list(): void {}

  @AvailableDuringMaintenance()
  @Get('exempt')
  exempt(): void {}
}

@Controller('habits-test')
class CoreLike {
  @Get()
  list(): void {}
}

@AdminController('system-test')
class AdminLike {
  @Get()
  list(): void {}
}

describe('route markers', () => {
  const reflector = new Reflector();

  it('reads the module and the maintenance exemption', () => {
    expect(routeSystemModule(reflector, JournalLike.prototype.list, JournalLike)).toBe('journal');
    expect(routeSystemModule(reflector, CoreLike.prototype.list, CoreLike)).toBeNull();
    expect(isMaintenanceExempt(reflector, JournalLike.prototype.exempt, JournalLike)).toBe(true);
    expect(isMaintenanceExempt(reflector, JournalLike.prototype.list, JournalLike)).toBe(false);
  });

  it('refuses an unknown or core module at declaration time', () => {
    expect(() => RequiresModule('teleport' as 'goals')).toThrow('Unknown system module.');
    // Core keys are not assignable to OptionalSystemModuleKey; the type system refuses them.
    expectTypeOf<Parameters<typeof RequiresModule>[0]>().not.toEqualTypeOf<SystemModuleKey>();
  });
});

describe('SystemAvailabilityGuard', () => {
  function contextFor(controller: object, handler: () => void) {
    const headers: Record<string, string> = {};
    const context = {
      getType: () => 'http',
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({
        getResponse: () => ({ setHeader: (k: string, v: string) => (headers[k] = v) }),
      }),
    } as unknown as ExecutionContext;
    return { context, headers };
  }

  function guard(snapshot: SystemSnapshot) {
    let reads = 0;
    const status = {
      snapshot: async () => {
        reads++;
        return snapshot;
      },
    } as unknown as SystemStatusService;
    return { guard: new SystemAvailabilityGuard(new Reflector(), status), reads: () => reads };
  }

  async function refusal(promise: Promise<boolean>): Promise<ApiException> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ApiException) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  }

  it('503 FEATURE_UNAVAILABLE on a switched-off module', async () => {
    const { guard: g } = guard(
      buildSnapshot([{ key: 'journal', enabled: false }], MAINTENANCE_OFF),
    );
    const { context } = contextFor(JournalLike, JournalLike.prototype.list);
    const error = await refusal(g.canActivate(context));
    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('FEATURE_UNAVAILABLE');
    expect(error.details).toEqual({ module: 'journal' });
    const core = contextFor(CoreLike, CoreLike.prototype.list);
    await expect(g.canActivate(core.context)).resolves.toBe(true);
  });

  it('503 MAINTENANCE with Retry-After; exempt routes pass', async () => {
    const { guard: g } = guard(buildSnapshot([], ON));
    const { context, headers } = contextFor(CoreLike, CoreLike.prototype.list);
    const error = await refusal(g.canActivate(context));
    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('MAINTENANCE');
    expect(headers['Retry-After']).toBe('600');
    const exempt = contextFor(JournalLike, JournalLike.prototype.exempt);
    await expect(g.canActivate(exempt.context)).resolves.toBe(true);
  });

  it('no Retry-After header when none is set', async () => {
    const { guard: g } = guard(buildSnapshot([], { ...ON, retryAfterSeconds: null }));
    const { context, headers } = contextFor(CoreLike, CoreLike.prototype.list);
    expect((await refusal(g.canActivate(context))).code).toBe('MAINTENANCE');
    expect(headers['Retry-After']).toBeUndefined();
  });

  it('never touches admin routes (no status read)', async () => {
    const { guard: g, reads } = guard(buildSnapshot([{ key: 'journal', enabled: false }], ON));
    const { context } = contextFor(AdminLike, AdminLike.prototype.list);
    await expect(g.canActivate(context)).resolves.toBe(true);
    expect(reads()).toBe(0);
  });
});

describe('admin input', () => {
  it('module keys come from the registry only', () => {
    expect(adminSystemModuleParamSchema.safeParse('ai_coach').success).toBe(true);
    expect(adminSystemModuleParamSchema.safeParse('habits').success).toBe(true);
    expect(adminSystemModuleParamSchema.safeParse('teleport').success).toBe(false);
    expect(adminSystemModuleParamSchema.safeParse('constructor').success).toBe(false);
  });

  it('maintenance body: strict, bounded, notices trimmed, empty notice → none', () => {
    expect(
      adminMaintenanceBodySchema.parse({
        enabled: true,
        message: { en: '  Back at 10:00 UTC ', fa: '' },
        retryAfterSeconds: 900,
      }),
    ).toEqual({
      enabled: true,
      message: { en: 'Back at 10:00 UTC', fa: null },
      retryAfterSeconds: 900,
    });
    expect(adminMaintenanceBodySchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
    expect(
      adminMaintenanceBodySchema.safeParse({ enabled: true, retryAfterSeconds: 5 }).success,
    ).toBe(false);
    expect(
      adminMaintenanceBodySchema.safeParse({ enabled: true, message: { en: 'x'.repeat(501) } })
        .success,
    ).toBe(false);
    expect(
      adminMaintenanceBodySchema.safeParse({ enabled: true, message: { en: 'a\u0007b' } }).success,
    ).toBe(false);
  });
});
