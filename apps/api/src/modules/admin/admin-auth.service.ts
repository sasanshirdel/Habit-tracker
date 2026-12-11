import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/index.js';
import { LoginLockedError, LoginThrottle, PasswordHasher } from '../identity/index.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminSessionService } from './admin-session.service.js';

/** DI token of the admin domain's sign-in lockout (namespace `admin-email`). */
export const ADMIN_LOGIN_THROTTLE = Symbol('ADMIN_LOGIN_THROTTLE');

export type AdminLoginResult =
  | {
      readonly kind: 'signed-in';
      readonly adminId: string;
      readonly token: string;
      readonly expiresAt: Date;
    }
  | { readonly kind: 'invalid-credentials' };

/** What the admin session read shows; the identity only once MFA is complete. */
export interface AdminSessionView {
  readonly admin: { readonly id: string; readonly email: string; readonly role: string } | null;
  readonly mfaVerified: boolean;
  readonly expiresAt: Date;
  readonly idleExpiresAt: Date;
}

/**
 * Admin sign-in and sign-out (backlog P10-01, ADR-0083). Mirrors the customer `AuthService`
 * (ADR-0018) on the admin tables:
 *
 * - **One Argon2id verification on every path** — unknown address, `pending` or `disabled`
 *   identity, identity without a password, wrong password, right password — through the shared
 *   `PasswordHasher` (dummy hash when there is nothing to compare), and **one answer** for every
 *   failure (401 `INVALID_CREDENTIALS`), so neither the body nor the timing says whether an
 *   address is an admin.
 * - Progressive lockout per submitted address in its own namespace (`admin-email`), whether or
 *   not the address exists; the `admin-auth` rate-limit class per client address comes first.
 * - A cookie already presented is revoked as `rotated` (session fixation).
 * - The new session is **password-only**: MFA is mandatory for every admin (ADR-0005) and arrives
 *   with P10-03, so the session reaches only `@AdminBeforeMfa()` routes and ends after 5 minutes
 *   unless P10-03's verification completes it.
 *
 * There is no registration, no password reset and no way to create or promote an admin here.
 * Nothing logs an address, password, token or hash.
 *
 * Audited (P10-05, ADR-0087): `admin.auth.sign_in` (success; refused `invalid_credentials` — with
 * the matching identity as target when the address belongs to one — or `locked`),
 * `admin.auth.lockout` when a failure locks the address, `admin.auth.sign_out`. The submitted
 * address is never recorded.
 */
@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger('AdminAuth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly hasher: PasswordHasher,
    @Inject(ADMIN_LOGIN_THROTTLE) private readonly throttle: LoginThrottle,
    private readonly sessions: AdminSessionService,
    private readonly audit: AdminAuditService,
  ) {}

  async login(
    input: { email: string; password: string },
    previousToken: string | undefined,
  ): Promise<AdminLoginResult> {
    try {
      await this.throttle.assertNotLocked(input.email);
    } catch (error) {
      if (error instanceof LoginLockedError) {
        await this.audit.record({
          action: 'admin.auth.sign_in',
          outcome: 'refused',
          actor: { type: 'anonymous' },
          details: { reason: 'locked' },
        });
      }
      throw error;
    }
    const admin = await this.prisma.adminIdentity.findUnique({
      where: { email: input.email },
      select: { id: true, status: true, passwordHash: true },
    });
    // Only an active identity has a hash worth comparing; everything else spends the dummy hash.
    const stored = admin?.status === 'active' ? admin.passwordHash : null;
    const verification = await this.hasher.verify(input.password, stored);
    if (!admin || stored === null || !verification.valid) {
      const { lockSeconds } = await this.throttle.recordFailure(input.email);
      await this.audit.record({
        action: 'admin.auth.sign_in',
        outcome: 'refused',
        actor: { type: 'anonymous' },
        targetAdminId: admin?.id ?? null,
        details: { reason: 'invalid_credentials' },
      });
      if (lockSeconds > 0) {
        await this.audit.record({
          action: 'admin.auth.lockout',
          outcome: 'success',
          actor: { type: 'system' },
          targetAdminId: admin?.id ?? null,
          details: { scope: 'sign_in', lockSeconds },
        });
      }
      return { kind: 'invalid-credentials' };
    }
    await this.throttle.recordSuccess(input.email);
    if (verification.needsRehash) await this.upgradeHash(admin.id, input.password);
    if (previousToken !== undefined) await this.sessions.revokeToken(previousToken, 'rotated');
    const { token, expiresAt, sessionId } = await this.sessions.create(admin.id);
    await this.audit.record({
      action: 'admin.auth.sign_in',
      outcome: 'success',
      actor: { type: 'admin', adminId: admin.id, sessionId },
      targetAdminId: admin.id,
      details: { mfaPending: true },
    });
    return { kind: 'signed-in', adminId: admin.id, token, expiresAt };
  }

  /**
   * Ends the presented admin session, if any (idempotent). Audited when a live session (`current`,
   * as the authenticator resolved it) was ended.
   */
  async logout(
    token: string | undefined,
    current?: { adminId: string; sessionId: string },
  ): Promise<void> {
    if (token === undefined) return;
    const revoked = await this.sessions.revokeToken(token, 'sign_out');
    if (revoked && current) {
      await this.audit.record({
        action: 'admin.auth.sign_out',
        outcome: 'success',
        actor: { type: 'admin', adminId: current.adminId, sessionId: current.sessionId },
        targetAdminId: current.adminId,
      });
    }
  }

  /**
   * The session read for `GET /admin/auth/session`. Before MFA it names nobody (`admin: null`):
   * a password alone does not disclose the identity's role or address.
   */
  async view(session: {
    adminId: string;
    mfaVerified: boolean;
    expiresAt: Date;
    idleExpiresAt: Date;
  }): Promise<AdminSessionView | null> {
    const base = {
      mfaVerified: session.mfaVerified,
      expiresAt: session.expiresAt,
      idleExpiresAt: session.idleExpiresAt,
    };
    if (!session.mfaVerified) return { admin: null, ...base };
    const admin = await this.prisma.adminIdentity.findFirst({
      where: { id: session.adminId, status: 'active' },
      select: { id: true, email: true, role: true },
    });
    return admin ? { admin, ...base } : null;
  }

  /** Re-hashes with the current parameters after a successful sign-in (best effort). */
  private async upgradeHash(adminId: string, password: string): Promise<void> {
    try {
      const passwordHash = await this.hasher.hash(password);
      await this.prisma.adminIdentity.update({ where: { id: adminId }, data: { passwordHash } });
    } catch (error) {
      this.logger.warn({
        msg: 'admin password hash upgrade failed',
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}
