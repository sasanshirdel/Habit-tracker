import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/index.js';
import type { AdminRole } from '../../generated/prisma/client.js';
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
  /** When MFA completed, and when the session last stepped up (P10-04); `null` if never. */
  readonly mfaVerifiedAt: Date | null;
  readonly reauthenticatedAt: Date | null;
  /** The identity's current role (read on every request). */
  readonly role: AdminRole;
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
  async create(
    adminId: string,
    now = new Date(),
  ): Promise<{ token: string; expiresAt: Date; sessionId: string }> {
    const { token, hash } = issueSecretToken();
    const expiresAt = new Date(now.getTime() + this.policy.absoluteLifetimeMs);
    const created = await this.prisma.$transaction(async (tx) => {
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
      return tx.adminSession.create({
        data: { adminId, tokenHash: hash, createdAt: now, lastUsedAt: now, expiresAt },
        select: { id: true },
      });
    });
    const hard = adminSessionHardEnd(
      { createdAt: now, expiresAt, mfaVerifiedAt: null },
      this.policy,
    );
    return { token, expiresAt: hard.at, sessionId: created.id };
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
        reauthenticatedAt: true,
        revokedAt: true,
        admin: { select: { status: true, role: true } },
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
      mfaVerifiedAt: row.mfaVerifiedAt,
      reauthenticatedAt: row.reauthenticatedAt,
      role: row.admin.role,
      expiresAt: verdict.expiresAt,
      idleExpiresAt: idleDeadlineAfterUse(verdict.expiresAt, this.policy, now),
    };
  }

  /**
   * Completes MFA for an open session (backlog P10-03, ADR-0084): the old token is revoked as
   * `rotated` and a **new** token is issued for a session with `mfa_verified_at` set (privilege
   * change → new identifier, against session fixation). The new session keeps the sign-in time and
   * stored hard end, so completing MFA never extends the absolute lifetime. Returns the new token
   * and the cookie's hard end, or `null` when the session is no longer open (signed out, rotated or
   * expired meanwhile).
   */
  async upgradeToMfa(
    sessionId: string,
    now = new Date(),
  ): Promise<{ token: string; expiresAt: Date } | null> {
    return this.rotate(sessionId, now, () => ({ mfaVerifiedAt: now, reauthenticatedAt: null }));
  }

  /**
   * Records a step-up re-verification (backlog P10-04, ADR-0086) for an MFA-complete session:
   * like {@link upgradeToMfa} the token is rotated (old row `rotated`, same sign-in time and hard
   * end — a step-up never extends the session), and the new row carries the original
   * `mfa_verified_at` and `reauthenticated_at = now`. `null` when the session is no longer open or
   * never completed MFA.
   */
  async stepUp(
    sessionId: string,
    now = new Date(),
  ): Promise<{ token: string; expiresAt: Date } | null> {
    return this.rotate(sessionId, now, (row) =>
      row.mfaVerifiedAt === null
        ? null
        : { mfaVerifiedAt: row.mfaVerifiedAt, reauthenticatedAt: now },
    );
  }

  private async rotate(
    sessionId: string,
    now: Date,
    next: (row: {
      mfaVerifiedAt: Date | null;
    }) => { mfaVerifiedAt: Date; reauthenticatedAt: Date | null } | null,
  ): Promise<{ token: string; expiresAt: Date } | null> {
    const { token, hash } = issueSecretToken();
    const rotated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.adminSession.findUnique({
        where: { id: sessionId },
        select: {
          adminId: true,
          createdAt: true,
          expiresAt: true,
          mfaVerifiedAt: true,
          revokedAt: true,
        },
      });
      if (!row || row.revokedAt !== null) return null;
      const levels = next(row);
      if (!levels) return null;
      const { count } = await tx.adminSession.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'rotated' },
      });
      if (count !== 1) return null;
      await tx.adminSession.create({
        data: {
          adminId: row.adminId,
          tokenHash: hash,
          createdAt: row.createdAt,
          lastUsedAt: now,
          expiresAt: row.expiresAt,
          mfaVerifiedAt: levels.mfaVerifiedAt,
          reauthenticatedAt: levels.reauthenticatedAt,
        },
        select: { id: true },
      });
      return { createdAt: row.createdAt, expiresAt: row.expiresAt, ...levels };
    });
    if (!rotated) return null;
    const hard = adminSessionHardEnd(rotated, this.policy);
    if (hard.at.getTime() <= now.getTime()) return null;
    return { token, expiresAt: hard.at };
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
