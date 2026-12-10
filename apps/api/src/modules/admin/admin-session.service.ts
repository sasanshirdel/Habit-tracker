import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/index.js';
import { hashSecretToken, issueSecretToken } from '../identity/index.js';
import {
  ADMIN_ENDED_SESSION_RETENTION_MS,
  adminSessionHardEnd,
  adminTouchIntervalMs,
  evaluateAdminSession,
  idleDeadlineAfterUse,
  type AdminSessionPolicy,
} from './admin-session.policy.js';

/** DI token of the validated {@link AdminSessionPolicy} (from the environment). */
export const ADMIN_SESSION_POLICY = Symbol('ADMIN_SESSION_POLICY');

/** An active admin session, as resolved from a presented token. */
export interface ActiveAdminSession {
  readonly sessionId: string;
  readonly adminId: string;
  readonly mfaVerified: boolean;
  /** Hard end (absolute or MFA-pending); the session never lasts longer. */
  readonly expiresAt: Date;
  /** End if unused from now on (this request counted as use). */
  readonly idleExpiresAt: Date;
}

/**
 * Server-side admin sessions (backlog P10-01, ADR-0083), mirroring the customer
 * `SessionService` (ADR-0017/0018) on their own table: the cookie carries a 256-bit random token,
 * the database only its SHA-256 hash; malformed and unknown tokens are indistinguishable. The
 * lifetime rules are `evaluateAdminSession` (short idle + absolute + MFA-pending), applied on
 * every request — there is no session cache, so sign-out, revocation and a disabled identity take
 * effect on the next request.
 */
@Injectable()
export class AdminSessionService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADMIN_SESSION_POLICY) private readonly policy: AdminSessionPolicy,
  ) {}

  /**
   * Creates a password-only session (MFA pending) and returns its token — the only place the
   * token ever exists — and its hard end for the cookie. In the same transaction the admin's
   * sessions that ended more than 30 days ago are deleted.
   */
  async create(adminId: string, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
    const { token, hash } = issueSecretToken();
    const expiresAt = new Date(now.getTime() + this.policy.absoluteLifetimeMs);
    await this.prisma.$transaction(async (tx) => {
      const cutoff = new Date(now.getTime() - ADMIN_ENDED_SESSION_RETENTION_MS);
      await tx.adminSession.deleteMany({
        where: {
          adminId,
          OR: [
            { revokedAt: { lt: cutoff } },
            { expiresAt: { lt: cutoff } },
            { lastUsedAt: { lt: new Date(cutoff.getTime() - this.policy.idleTimeoutMs) } },
          ],
        },
      });
      await tx.adminSession.create({
        data: { adminId, tokenHash: hash, createdAt: now, lastUsedAt: now, expiresAt },
        select: { id: true },
      });
    });
    const hard = adminSessionHardEnd(
      { createdAt: now, expiresAt, mfaVerifiedAt: null },
      this.policy,
    );
    return { token, expiresAt: hard.at };
  }

  /**
   * The active session for a presented token (see `evaluateAdminSession`), or `null`. Counts the
   * request as use: `last_used_at` is refreshed at most once per touch interval.
   */
  async resolve(presented: unknown, now = new Date()): Promise<ActiveAdminSession | null> {
    const tokenHash = hashSecretToken(presented);
    if (!tokenHash) return null;
    const row = await this.prisma.adminSession.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        adminId: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
        mfaVerifiedAt: true,
        revokedAt: true,
        admin: { select: { status: true } },
      },
    });
    if (!row) return null;
    const verdict = evaluateAdminSession(
      { ...row, identityStatus: row.admin.status },
      this.policy,
      now,
    );
    if (!verdict.active) return null;
    if (now.getTime() - row.lastUsedAt.getTime() >= adminTouchIntervalMs(this.policy)) {
      await this.prisma.adminSession.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { lastUsedAt: now },
      });
    }
    return {
      sessionId: row.id,
      adminId: row.adminId,
      mfaVerified: row.mfaVerifiedAt !== null,
      expiresAt: verdict.expiresAt,
      idleExpiresAt: idleDeadlineAfterUse(verdict.expiresAt, this.policy, now),
    };
  }

  /**
   * Ends the session a presented token belongs to, if it is still open (sign-out, rotation).
   * Unknown or malformed tokens do nothing. Returns whether one was ended.
   */
  async revokeToken(
    presented: unknown,
    reason: 'sign_out' | 'rotated',
    now = new Date(),
  ): Promise<boolean> {
    const tokenHash = hashSecretToken(presented);
    if (!tokenHash) return false;
    const { count } = await this.prisma.adminSession.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
    });
    return count === 1;
  }
}
