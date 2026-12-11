import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import { PasswordHasher } from '../identity/index.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminMfaService } from './admin-mfa.service.js';
import { hashEnrolmentToken } from './enrolment-token.js';

/** One answer for an unknown, malformed, expired or spent token, or an identity not pending. */
export class AdminEnrolmentInvalidTokenError extends ApiException {
  constructor() {
    super(
      HttpStatus.UNAUTHORIZED,
      'ADMIN_ENROLMENT_INVALID_TOKEN',
      'The enrolment token is invalid or has expired.',
    );
  }
}

interface ResolvedToken {
  readonly tokenId: string;
  readonly adminId: string;
  readonly expiresAt: Date;
  readonly hasPassword: boolean;
}

/**
 * Single-use admin enrolment (backlog P10-02, SECURITY.md §2, ADR-0085) — the only way a
 * `pending` admin identity (the Owner created by the bootstrap CLI) becomes `active`:
 *
 * 1. `start(token, password)` — the token must be unspent, unexpired and belong to a `pending`
 *    identity. Sets the password the enrolling person chose (Argon2id) and starts TOTP enrolment
 *    (`AdminMfaService.beginTotpEnrolment`), returning the secret once. May be repeated with the
 *    same token until it expires (new password, new secret).
 * 2. `complete(token, code)` — confirms the TOTP factor with a code from the authenticator
 *    (`AdminMfaService.confirmTotpEnrolment`: per-admin lockout, replay guard), issues the
 *    recovery codes, and in one transaction spends the token and activates the identity — only
 *    if it has a password and a confirmed factor. Audited (`admin.enrolment.completed`).
 *
 * No session is created: the new admin then signs in normally (password + TOTP). Because an
 * identity becomes `active` only here, an admin created by the bootstrap can never hold a
 * password-only session without a confirmed factor, so P10-03's "first enrolment from a
 * password-only session" path never applies to it. Nothing logs a token, password or code.
 */
@Injectable()
export class AdminEnrolmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hasher: PasswordHasher,
    private readonly mfa: AdminMfaService,
    private readonly audit: AdminAuditService,
  ) {}

  async start(
    token: string,
    password: string,
    now = new Date(),
  ): Promise<{ secret: string; otpauthUri: string; expiresAt: Date }> {
    const resolved = await this.resolve(token, now, 'admin.enrolment.started');
    if (await this.mfa.hasConfirmedFactor(resolved.adminId)) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'ADMIN_MFA_ALREADY_ENROLLED',
        'This second factor is already enrolled.',
      );
    }
    const passwordHash = await this.hasher.hash(password);
    const { count } = await this.prisma.adminIdentity.updateMany({
      where: { id: resolved.adminId, status: 'pending' },
      data: { passwordHash },
    });
    if (count !== 1) throw new AdminEnrolmentInvalidTokenError();
    await this.audit.record({
      action: 'admin.enrolment.started',
      outcome: 'success',
      actor: { type: 'admin', adminId: resolved.adminId },
      targetAdminId: resolved.adminId,
      details: { passwordSet: true },
    });
    const enrolment = await this.mfa.beginTotpEnrolment(resolved.adminId, { mfaVerified: false });
    return { ...enrolment, expiresAt: resolved.expiresAt };
  }

  async complete(
    token: string,
    code: string,
    now = new Date(),
  ): Promise<{ recoveryCodes: readonly string[] }> {
    const resolved = await this.resolve(token, now, 'admin.enrolment.completed');
    if (!resolved.hasPassword) throw enrolmentRequired();
    let recoveryCodes: string[] | null;
    if (await this.mfa.hasConfirmedFactor(resolved.adminId)) {
      // An earlier completion confirmed the factor but did not activate (interrupted): prove the
      // authenticator again and issue a fresh set (the earlier one was never shown for sure).
      await this.mfa.verify(resolved.adminId, 'totp', code, now, 'enrolment');
      recoveryCodes = await this.mfa.regenerateRecoveryCodes(resolved.adminId);
    } else {
      const status = await this.mfa.status(resolved.adminId);
      if (!status.totp.pending) throw enrolmentRequired();
      recoveryCodes = (await this.mfa.confirmTotpEnrolment(resolved.adminId, code, now))
        .recoveryCodes;
      recoveryCodes ??= await this.mfa.regenerateRecoveryCodes(resolved.adminId);
    }
    const activated = await this.prisma.$transaction(async (tx) => {
      const spent = await tx.adminEnrolmentToken.updateMany({
        where: { id: resolved.tokenId, usedAt: null },
        data: { usedAt: now },
      });
      if (spent.count !== 1) return false;
      const active = await tx.adminIdentity.updateMany({
        where: {
          id: resolved.adminId,
          status: 'pending',
          passwordHash: { not: null },
          mfaFactors: { some: { confirmedAt: { not: null } } },
        },
        data: { status: 'active' },
      });
      if (active.count !== 1) throw new AdminEnrolmentInvalidTokenError();
      await this.audit.record(
        {
          action: 'admin.enrolment.completed',
          outcome: 'success',
          actor: { type: 'admin', adminId: resolved.adminId },
          targetAdminId: resolved.adminId,
          details: { factor: 'totp' },
          before: { status: 'pending' },
          after: { status: 'active' },
        },
        tx,
      );
      return true;
    });
    if (!activated) throw new AdminEnrolmentInvalidTokenError();
    return { recoveryCodes };
  }

  /** The token's identity, or 401 (an unusable token is audited as refused, `invalid_token`). */
  private async resolve(
    token: string,
    now: Date,
    action: 'admin.enrolment.started' | 'admin.enrolment.completed',
  ): Promise<ResolvedToken> {
    const refuse = async (): Promise<never> => {
      await this.audit.record({
        action,
        outcome: 'refused',
        actor: { type: 'anonymous' },
        details: { reason: 'invalid_token' },
      });
      throw new AdminEnrolmentInvalidTokenError();
    };
    const tokenHash = hashEnrolmentToken(token);
    if (!tokenHash) return refuse();
    const row = await this.prisma.adminEnrolmentToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        expiresAt: true,
        usedAt: true,
        admin: { select: { id: true, status: true, passwordHash: true } },
      },
    });
    if (
      !row ||
      row.usedAt !== null ||
      row.expiresAt.getTime() <= now.getTime() ||
      row.admin.status !== 'pending'
    ) {
      return refuse();
    }
    return {
      tokenId: row.id,
      adminId: row.admin.id,
      expiresAt: row.expiresAt,
      hasPassword: row.admin.passwordHash !== null,
    };
  }
}

function enrolmentRequired(): ApiException {
  return new ApiException(
    HttpStatus.CONFLICT,
    'ADMIN_MFA_ENROLMENT_REQUIRED',
    'Enrol a second factor first.',
  );
}
