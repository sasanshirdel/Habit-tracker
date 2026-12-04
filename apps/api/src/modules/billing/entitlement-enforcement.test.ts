import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { attachPrincipal, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiException } from '../../common/index.js';
import {
  entitlementErrorDetailsSchema,
  entitlementForbiddenErrorSchema,
} from './billing.schemas.js';
import {
  checkFeature,
  checkLimit,
  entitlementLimitError,
  entitlementRequiredError,
} from './entitlement-enforcement.js';
import type { EntitlementService } from './entitlement.service.js';
import { UserEntitlements, resolveEntitlements } from './entitlements.js';
import {
  EntitlementGuard,
  REQUIRED_ENTITLEMENT_METADATA,
  RequiresEntitlement,
} from './requires-entitlement.js';

// Unit (backlog P9-02, ADR-0075): the central checks, their error shape and the guard.
const plan = (rows: Parameters<typeof resolveEntitlements>[0]) =>
  new UserEntitlements(
    { key: 't', names: { en: 'T', fa: 'ت' }, version: 1 },
    null,
    resolveEntitlements(rows),
  );
const FREE = plan([
  { key: 'habits.active.max', kind: 'limit', boolValue: null, limitValue: 10n },
  { key: 'goals.active.max', kind: 'limit', boolValue: null, limitValue: 3 },
  { key: 'ai.coach', kind: 'boolean', boolValue: true, limitValue: null },
]);
const UNLIMITED = plan([
  { key: 'habits.active.max', kind: 'limit', boolValue: null, limitValue: null },
]);

function thrown(fn: () => void): ApiException {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiException) return error;
    throw error;
  }
  throw new Error('did not throw');
}

describe('checkLimit', () => {
  it('allows below the limit and refuses at or above it with 403 ENTITLEMENT_LIMIT', () => {
    expect(() => checkLimit(FREE, 'habits.active.max', 0)).not.toThrow();
    expect(() => checkLimit(FREE, 'habits.active.max', 9)).not.toThrow();
    const at = thrown(() => checkLimit(FREE, 'habits.active.max', 10));
    expect([at.getStatus(), at.code]).toEqual([403, 'ENTITLEMENT_LIMIT']);
    expect(at.details).toEqual({ key: 'habits.active.max', limit: 10, current: 10 });
    // A grandfathered user above the limit is refused with the live count, never "fixed".
    expect(thrown(() => checkLimit(FREE, 'goals.active.max', 7)).details).toEqual({
      key: 'goals.active.max',
      limit: 3,
      current: 7,
    });
  });

  it('never refuses an unlimited (null) limit', () => {
    expect(() => checkLimit(UNLIMITED, 'habits.active.max', 1_000_000)).not.toThrow();
  });

  it('is closed for a missing key (limit 0)', () => {
    expect(thrown(() => checkLimit(UNLIMITED, 'goals.active.max', 0)).details).toEqual({
      key: 'goals.active.max',
      limit: 0,
      current: 0,
    });
  });

  it('refuses a count that is not a non-negative integer', () => {
    expect(() => checkLimit(FREE, 'habits.active.max', -1)).toThrow(RangeError);
    expect(() => checkLimit(FREE, 'habits.active.max', 1.5)).toThrow(RangeError);
  });
});

describe('checkFeature', () => {
  it('passes an included feature and refuses a missing one with 403 ENTITLEMENT_REQUIRED', () => {
    expect(() => checkFeature(FREE, 'ai.coach')).not.toThrow();
    const off = thrown(() => checkFeature(UNLIMITED, 'ai.coach'));
    expect([off.getStatus(), off.code]).toEqual([403, 'ENTITLEMENT_REQUIRED']);
    expect(off.details).toEqual({ key: 'ai.coach', limit: null, current: null });
  });
});

describe('error schemas', () => {
  it('document exactly the details the errors carry', () => {
    for (const error of [
      entitlementRequiredError('integrations'),
      entitlementLimitError('goals.active.max', 3, 4),
    ]) {
      expect(entitlementErrorDetailsSchema.parse(error.details)).toEqual(error.details);
      const body = {
        error: { code: error.code, message: error.message, details: error.details, requestId: 'r' },
      };
      expect(entitlementForbiddenErrorSchema.parse(body)).toEqual(body);
    }
  });
});

describe('EntitlementGuard / @RequiresEntitlement', () => {
  class Controller {
    @RequiresEntitlement('ai.coach')
    gated(): void {}
    open(): void {}
  }
  const principal = { userId: 'u1' } as RequestPrincipal;
  function context(handler: () => void, signedIn = true): ExecutionContext {
    const req = {} as IncomingMessage;
    if (signedIn) attachPrincipal(req, principal);
    return {
      getHandler: () => handler,
      getClass: () => Controller,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
  }
  const guardWith = (resolved: UserEntitlements) => {
    const forRequest = vi.fn(async () => resolved);
    const service = { forRequest } as unknown as EntitlementService;
    return { guard: new EntitlementGuard(new Reflector(), service), forRequest };
  };

  it('stores the key as route metadata', () => {
    expect(Reflect.getMetadata(REQUIRED_ENTITLEMENT_METADATA, Controller.prototype.gated)).toBe(
      'ai.coach',
    );
  });

  it('lets an ungated route through without reading the plan', async () => {
    const { guard, forRequest } = guardWith(UNLIMITED);
    await expect(guard.canActivate(context(Controller.prototype.open))).resolves.toBe(true);
    expect(forRequest).not.toHaveBeenCalled();
  });

  it('reads the plan once per request (by principal) and enforces the feature', async () => {
    const ok = guardWith(FREE);
    await expect(ok.guard.canActivate(context(Controller.prototype.gated))).resolves.toBe(true);
    expect(ok.forRequest).toHaveBeenCalledWith(principal, 'u1');
    const off = guardWith(UNLIMITED);
    await expect(off.guard.canActivate(context(Controller.prototype.gated))).rejects.toMatchObject({
      code: 'ENTITLEMENT_REQUIRED',
    });
  });

  it('answers 401 without a principal (never trusts the client)', async () => {
    const { guard } = guardWith(FREE);
    await expect(
      guard.canActivate(context(Controller.prototype.gated, false)),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});
