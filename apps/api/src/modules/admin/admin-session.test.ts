import type { IncomingMessage, ServerResponse } from 'node:http';
import 'reflect-metadata';
import { Controller, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import {
  AdminBeforeMfa,
  AdminPublic,
  adminRouteAccess,
  isAdminController,
} from '../../common/auth/index.js';
import { csrfTokenFor } from '../identity/index.js';
import { isUnderPath } from '../../common/security/security-headers.js';
import { adminEnvProblems, validateEnv } from '../../config/env.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  ADMIN_CSRF_TOKEN_LENGTH,
  adminCsrfTokenFor,
  adminCsrfTokenMatches,
  clearAdminSessionCookie,
  readAdminSessionCookie,
  setAdminSessionCookie,
} from './admin-session-cookie.js';
import {
  ADMIN_MFA_PENDING_LIFETIME_MS,
  ADMIN_SESSION_MAX_LIFETIME_MS,
  adminSessionHardEnd,
  adminSessionPolicyFrom,
  adminTouchIntervalMs,
  evaluateAdminSession,
  idleDeadlineAfterUse,
  type AdminSessionRow,
} from './admin-session.policy.js';

const MIN = 60_000;
const policy = adminSessionPolicyFrom({
  ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 15,
  ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 480,
});
const t0 = new Date('2027-01-07T09:00:00.000Z');
const at = (ms: number) => new Date(t0.getTime() + ms);

function row(overrides: Partial<AdminSessionRow> = {}): AdminSessionRow {
  return {
    createdAt: t0,
    lastUsedAt: t0,
    expiresAt: at(policy.absoluteLifetimeMs),
    mfaVerifiedAt: t0,
    revokedAt: null,
    identityStatus: 'active',
    ...overrides,
  };
}

describe('admin session policy (P10-01)', () => {
  it('reads the configured minutes and refuses unsafe combinations', () => {
    expect(policy).toEqual({ idleTimeoutMs: 15 * MIN, absoluteLifetimeMs: 480 * MIN });
    expect(() =>
      adminSessionPolicyFrom({
        ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 60,
        ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 30,
      }),
    ).toThrow();
    expect(() =>
      adminSessionPolicyFrom({
        ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 15,
        ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 13 * 60,
      }),
    ).toThrow();
    expect(ADMIN_SESSION_MAX_LIFETIME_MS).toBe(12 * 60 * MIN);
  });

  it('keeps an MFA-verified session alive while it is used, until the absolute limit', () => {
    const verdict = evaluateAdminSession(row({ lastUsedAt: at(14 * MIN) }), policy, at(20 * MIN));
    expect(verdict).toEqual({
      active: true,
      expiresAt: at(480 * MIN),
      idleExpiresAt: at(29 * MIN),
    });
    expect(evaluateAdminSession(row({ lastUsedAt: at(479 * MIN) }), policy, at(480 * MIN))).toEqual(
      { active: false, reason: 'absolute' },
    );
  });

  it('ends after the idle timeout without use (boundary inclusive)', () => {
    expect(evaluateAdminSession(row(), policy, at(15 * MIN - 1)).active).toBe(true);
    expect(evaluateAdminSession(row(), policy, at(15 * MIN))).toEqual({
      active: false,
      reason: 'idle',
    });
  });

  it('applies a lowered absolute setting to existing sessions, never a raised one', () => {
    const shorter = adminSessionPolicyFrom({
      ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 15,
      ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 60,
    });
    const used = row({ lastUsedAt: at(59 * MIN) });
    expect(evaluateAdminSession(used, shorter, at(60 * MIN))).toEqual({
      active: false,
      reason: 'absolute',
    });
    const longer = adminSessionPolicyFrom({
      ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 15,
      ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 720,
    });
    const old = row({ lastUsedAt: at(479 * MIN) });
    expect(evaluateAdminSession(old, longer, at(480 * MIN))).toEqual({
      active: false,
      reason: 'absolute',
    });
  });

  it('ends a password-only session 5 minutes after sign-in, even when used', () => {
    const pending = row({ mfaVerifiedAt: null, lastUsedAt: at(4 * MIN) });
    expect(adminSessionHardEnd(pending, policy)).toEqual({
      at: at(ADMIN_MFA_PENDING_LIFETIME_MS),
      reason: 'mfa-pending-expired',
    });
    expect(evaluateAdminSession(pending, policy, at(4 * MIN))).toEqual({
      active: true,
      expiresAt: at(5 * MIN),
      idleExpiresAt: at(5 * MIN),
    });
    expect(evaluateAdminSession(pending, policy, at(5 * MIN))).toEqual({
      active: false,
      reason: 'mfa-pending-expired',
    });
  });

  it('ends revoked sessions and sessions of identities that are not active', () => {
    expect(evaluateAdminSession(row({ revokedAt: t0 }), policy, at(MIN))).toEqual({
      active: false,
      reason: 'revoked',
    });
    for (const identityStatus of ['pending', 'disabled'] as const) {
      expect(evaluateAdminSession(row({ identityStatus }), policy, at(MIN))).toEqual({
        active: false,
        reason: 'identity-inactive',
      });
    }
  });

  it('touches often enough that an active admin never idles out', () => {
    expect(adminTouchIntervalMs(policy)).toBe(MIN);
    const tight = adminSessionPolicyFrom({
      ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 5,
      ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 30,
    });
    expect(adminTouchIntervalMs(tight)).toBe(MIN);
    expect(adminTouchIntervalMs({ idleTimeoutMs: 2 * MIN, absoluteLifetimeMs: 30 * MIN })).toBe(
      30_000,
    );
    expect(idleDeadlineAfterUse(at(20 * MIN), policy, at(10 * MIN))).toEqual(at(20 * MIN));
    expect(idleDeadlineAfterUse(at(480 * MIN), policy, at(10 * MIN))).toEqual(at(25 * MIN));
  });
});

describe('admin cookie and CSRF token (P10-01)', () => {
  function response() {
    const headers: Record<string, string> = {};
    return {
      headers,
      res: { setHeader: (k: string, v: string) => (headers[k] = v) } as unknown as ServerResponse,
    };
  }

  it('sets a host-only, Secure, HttpOnly, SameSite=Strict cookie capped at the session end', () => {
    const { headers, res } = response();
    setAdminSessionCookie(res, 'tok', at(5 * MIN), t0);
    expect(headers['Set-Cookie']).toBe(
      '__Host-admin_session=tok; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Strict',
    );
    clearAdminSessionCookie(res);
    expect(headers['Set-Cookie']).toBe(
      '__Host-admin_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict',
    );
  });

  it('reads only the admin cookie, never the customer one', () => {
    const req = (cookie: string) => ({ headers: { cookie } }) as unknown as IncomingMessage;
    expect(readAdminSessionCookie(req('__Host-session=customer'))).toBeUndefined();
    expect(readAdminSessionCookie(req('__Host-session=c; __Host-admin_session=a'))).toBe('a');
    expect(readAdminSessionCookie(req('__Host-admin_session='))).toBeUndefined();
  });

  it('derives a CSRF token that differs from the customer token of the same secret', () => {
    const token = 'x'.repeat(43);
    const admin = adminCsrfTokenFor(token);
    expect(admin).toHaveLength(ADMIN_CSRF_TOKEN_LENGTH);
    expect(admin).not.toBe(csrfTokenFor(token));
    expect(adminCsrfTokenMatches(admin, admin)).toBe(true);
    expect(adminCsrfTokenMatches(csrfTokenFor(token), admin)).toBe(false);
    expect(adminCsrfTokenMatches(undefined, admin)).toBe(false);
    expect(adminCsrfTokenMatches(['a'], admin)).toBe(false);
  });
});

describe('admin route detection (P10-01)', () => {
  const reflector = new Reflector();

  @AdminController('things')
  class Things {
    @Get() list(): void {}
    @AdminBeforeMfa() @Get('pre') pre(): void {}
    @AdminPublic() @Get('open') open(): void {}
    @AdminPublic({ session: 'optional' }) @Get('maybe') maybe(): void {}
  }

  // Under admin/ but without the marker: still an admin route, at the strictest level.
  @Controller('admin/forgotten')
  class Forgotten {
    @Get() list(): void {}
  }

  @Controller('administrators')
  class NotAdmin {
    @Get() list(): void {}
  }

  const access = (c: new () => object, name: string) =>
    adminRouteAccess(
      reflector,
      (c.prototype as Record<string, () => void>)[name]!,
      c as unknown as never,
    );

  it('defaults admin routes to MFA and honours the explicit markers', () => {
    expect(access(Things, 'list')).toBe('mfa');
    expect(access(Things, 'pre')).toBe('session');
    expect(access(Things, 'open')).toBe('public');
    expect(access(Things, 'maybe')).toBe('optional');
  });

  it('treats every controller under admin/ as admin, nothing else', () => {
    expect(access(Forgotten, 'list')).toBe('mfa');
    expect(access(NotAdmin, 'list')).toBeNull();
    expect(isAdminController(reflector, Forgotten as never)).toBe(true);
  });

  it('refuses admin controller paths that escape admin/', () => {
    expect(() => AdminController('')).toThrow();
    expect(() => AdminController('../users')).toThrow();
  });

  it('matches the admin path prefix case-insensitively for CORS', () => {
    expect(isUnderPath('/api/v1/admin/auth/login', '/api/v1/admin')).toBe(true);
    expect(isUnderPath('/API/V1/Admin/auth/login?x=1', '/api/v1/admin')).toBe(true);
    expect(isUnderPath('/api/v1/admin', '/api/v1/admin')).toBe(true);
    expect(isUnderPath('/api/v1/administrators', '/api/v1/admin')).toBe(false);
    expect(isUnderPath('/api/v1/auth/login', '/api/v1/admin')).toBe(false);
  });
});

describe('admin environment (P10-01)', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
  };

  it('has safe defaults: no admin origin, 15 min idle, 8 h absolute', () => {
    const env = validateEnv(base);
    expect(env.ADMIN_CORS_ORIGINS).toEqual([]);
    expect(env.ADMIN_SESSION_IDLE_TIMEOUT_MINUTES).toBe(15);
    expect(env.ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES).toBe(480);
  });

  it('refuses an admin origin shared with the customer web app, and idle > absolute', () => {
    expect(() =>
      validateEnv({
        ...base,
        CORS_ORIGINS: 'https://app.example',
        ADMIN_CORS_ORIGINS: 'https://app.example',
      }),
    ).toThrow(/ADMIN_CORS_ORIGINS/);
    expect(
      adminEnvProblems({
        CORS_ORIGINS: ['https://app.example'],
        ADMIN_CORS_ORIGINS: ['https://admin.example'],
        ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 60,
        ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 30,
      }),
    ).toEqual([
      'ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: must not exceed ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES',
    ]);
    expect(() => validateEnv({ ...base, ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: '4' })).toThrow();
    expect(() => validateEnv({ ...base, ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: '721' })).toThrow();
  });
});
