import { describe, expect, it } from 'vitest';
import {
  adminMaintenanceBodySchema,
  adminSystemModuleParamSchema,
} from './admin-system.schemas.js';

// P10-12 part 1 (ADR-0091): admin input for module switches and maintenance mode.

describe('admin system input', () => {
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
