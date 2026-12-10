import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiException } from '../../common/errors/api-exception.js';
import type { AdminMfaEncryptionKey } from '../../config/admin-mfa-env.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { LoginThrottle } from '../identity/index.js';
import { openTotpSecret, sealTotpSecret } from './mfa-secret-box.js';
import { generateRecoveryCodes, hashRecoveryCode } from './recovery-codes.js';
import { base32Encode, generateTotpSecret, totpProvisioningUri, verifyTotp } from './totp.js';

/** DI token of the per-admin MFA verification lockout (namespace `admin-mfa`). */
export const ADMIN_MFA_THROTTLE = Symbol('ADMIN_MFA_THROTTLE');

export type AdminMfaMethod = 'totp' | 'recovery_code';

/** What an admin has enrolled (no secrets). */
export interface AdminMfaStatus {
  readonly totp: { readonly enrolled: boolean; readonly pending: boolean };
  readonly recoveryCodesRemaining: number;
  /** No usable factor yet: the next step is enrolment, not verification. */
  readonly enrolmentRequired: boolean;
}

/** One answer for every failed verification (wrong, malformed, replayed, spent, none enrolled). */
export class AdminMfaInvalidCodeError extends ApiException {
  constructor() {
    super(HttpStatus.UNAUTHORIZED, 'ADMIN_MFA_INVALID_CODE', 'The code is not valid.');
  }
}

const unavailable = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'SERVICE_UNAVAILABLE',
    'Service temporarily unavailable.',
  );

/**
 * Admin multi-factor authentication (backlog P10-03, ADR-0084): TOTP factors and single-use
 * recovery codes. WebAuthn/passkeys are a recorded follow-up; they join as another factor kind
 * behind the same `hasConfirmedFactor` / `verify` seam.
 *
 * - **Enrolment** (`beginTotpEnrolment` → `confirmTotpEnrolment`): a password-only session may
 *   enrol only while the identity has **no** confirmed factor (first enrolment, the forced
 *   enrolment P10-02's bootstrap builds on); once one exists, only an MFA-complete session can
 *   change factors. The secret is stored encrypted (AES-256-GCM) and becomes usable only after a
 *   valid code proves the authenticator has it. The first confirmation issues the recovery codes.
 * - **Verification** (`verify`): TOTP (±1 step, each step at most once) or a recovery code (each
 *   once). Every failure is the same 401 `ADMIN_MFA_INVALID_CODE` and counts towards a progressive
 *   per-admin lockout (`admin-mfa` namespace of the sign-in lockout: 5 failures → 1 min, doubling
 *   to 15 min) — while locked, every attempt is refused with 429 without checking the code.
 * - **No bypass and no last-factor removal**: no route turns MFA off, and removing the last
 *   confirmed factor is refused (409 `ADMIN_MFA_LAST_FACTOR`).
 *
 * Nothing logs a secret, code or hash.
 */
@Injectable()
export class AdminMfaService {
  private readonly key: AdminMfaEncryptionKey | undefined;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADMIN_MFA_THROTTLE) private readonly throttle: LoginThrottle,
    config: ConfigService<Env, true>,
  ) {
    this.key = config.get('ADMIN_MFA_ENCRYPTION_KEY', { infer: true });
  }

  async status(adminId: string): Promise<AdminMfaStatus> {
    const [totp, recoveryCodesRemaining] = await Promise.all([
      this.prisma.adminMfaFactor.findUnique({
        where: { adminId_kind: { adminId, kind: 'totp' } },
        select: { confirmedAt: true },
      }),
      this.prisma.adminRecoveryCode.count({ where: { adminId, usedAt: null } }),
    ]);
    const enrolled = totp?.confirmedAt != null;
    return {
      totp: { enrolled, pending: totp != null && !enrolled },
      recoveryCodesRemaining,
      enrolmentRequired: !enrolled,
    };
  }

  /** Whether the identity has at least one confirmed (usable) second factor. */
  async hasConfirmedFactor(adminId: string): Promise<boolean> {
    const count = await this.prisma.adminMfaFactor.count({
      where: { adminId, confirmedAt: { not: null } },
    });
    return count > 0;
  }

  /**
   * Starts (or restarts) TOTP enrolment: stores a fresh encrypted secret as a pending factor and
   * returns it once for the authenticator app. Refused with 409 `ADMIN_MFA_ALREADY_ENROLLED` when
   * TOTP is already confirmed, and with 403 `ADMIN_MFA_REQUIRED` for a password-only session of an
   * identity that already has a factor.
   */
  async beginTotpEnrolment(
    adminId: string,
    session: { mfaVerified: boolean },
  ): Promise<{ secret: string; otpauthUri: string }> {
    const key = this.requireKey();
    if (!session.mfaVerified && (await this.hasConfirmedFactor(adminId))) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_MFA_REQUIRED',
        'Complete multi-factor authentication first.',
      );
    }
    const existing = await this.prisma.adminMfaFactor.findUnique({
      where: { adminId_kind: { adminId, kind: 'totp' } },
      select: { id: true, confirmedAt: true },
    });
    if (existing?.confirmedAt) throw alreadyEnrolled();
    const secret = generateTotpSecret();
    const totpSecretCiphertext = sealTotpSecret(key, adminId, secret);
    if (existing) {
      const { count } = await this.prisma.adminMfaFactor.updateMany({
        where: { id: existing.id, confirmedAt: null },
        data: { totpSecretCiphertext, totpLastStep: null, createdAt: new Date() },
      });
      if (count !== 1) throw alreadyEnrolled();
    } else {
      try {
        await this.prisma.adminMfaFactor.create({
          data: { adminId, kind: 'totp', totpSecretCiphertext },
          select: { id: true },
        });
      } catch {
        // A concurrent enrolment created the row first.
        throw alreadyEnrolled();
      }
    }
    return { secret: base32Encode(secret), otpauthUri: totpProvisioningUri(secret) };
  }

  /**
   * Confirms a pending TOTP factor with a code from the authenticator. Returns the recovery codes
   * issued with it (once, when the identity has no unused ones), or `null`.
   */
  async confirmTotpEnrolment(
    adminId: string,
    code: string,
    now = new Date(),
  ): Promise<{ recoveryCodes: string[] | null }> {
    const key = this.requireKey();
    await this.throttle.assertNotLocked(adminId);
    const factor = await this.prisma.adminMfaFactor.findUnique({
      where: { adminId_kind: { adminId, kind: 'totp' } },
      select: { id: true, confirmedAt: true, totpSecretCiphertext: true },
    });
    const pending = factor && factor.confirmedAt === null ? factor : null;
    const secret =
      pending?.totpSecretCiphertext != null
        ? openTotpSecret(key, adminId, pending.totpSecretCiphertext)
        : null;
    const step = secret ? verifyTotp(secret, code, now.getTime(), null) : null;
    if (!pending || step === null) return this.fail(adminId);
    const issued = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.adminMfaFactor.updateMany({
        where: { id: pending.id, confirmedAt: null },
        data: { confirmedAt: now, lastUsedAt: now, totpLastStep: BigInt(step) },
      });
      if (count !== 1) return undefined;
      const unused = await tx.adminRecoveryCode.count({ where: { adminId, usedAt: null } });
      if (unused > 0) return null;
      return replaceRecoveryCodes(tx, adminId);
    });
    if (issued === undefined) return this.fail(adminId);
    await this.throttle.recordSuccess(adminId);
    return { recoveryCodes: issued };
  }

  /**
   * Verifies a second factor for sign-in. Resolves when the code is valid (and consumes it:
   * the TOTP step or the recovery code can never be used again); otherwise throws
   * {@link AdminMfaInvalidCodeError} (or the lockout's 429).
   */
  async verify(
    adminId: string,
    method: AdminMfaMethod,
    code: string,
    now = new Date(),
  ): Promise<void> {
    await this.throttle.assertNotLocked(adminId);
    const ok =
      method === 'totp'
        ? await this.consumeTotp(adminId, code, now)
        : await this.consumeRecoveryCode(adminId, code, now);
    if (!ok) return this.fail(adminId);
    await this.throttle.recordSuccess(adminId);
  }

  /** Replaces every recovery code of the identity with a new set (shown once). */
  async regenerateRecoveryCodes(adminId: string): Promise<string[]> {
    if (!(await this.hasConfirmedFactor(adminId))) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'ADMIN_MFA_ENROLMENT_REQUIRED',
        'Enrol a second factor first.',
      );
    }
    return this.prisma.$transaction((tx) => replaceRecoveryCodes(tx, adminId));
  }

  /**
   * Removes the TOTP factor. A pending (unconfirmed) enrolment is simply cancelled; a confirmed
   * factor is removed only while another confirmed factor remains — never the last one
   * (409 `ADMIN_MFA_LAST_FACTOR`). Today TOTP is the only factor kind, so a confirmed TOTP factor
   * can never be removed (WebAuthn will make it possible).
   */
  async removeTotp(adminId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const factor = await tx.adminMfaFactor.findUnique({
        where: { adminId_kind: { adminId, kind: 'totp' } },
        select: { id: true, confirmedAt: true },
      });
      if (!factor) return;
      if (factor.confirmedAt !== null) {
        const others = await tx.adminMfaFactor.count({
          where: { adminId, confirmedAt: { not: null }, id: { not: factor.id } },
        });
        if (others === 0) {
          throw new ApiException(
            HttpStatus.CONFLICT,
            'ADMIN_MFA_LAST_FACTOR',
            'The last second factor cannot be removed.',
          );
        }
      }
      await tx.adminMfaFactor.delete({ where: { id: factor.id } });
    });
  }

  private async consumeTotp(adminId: string, code: string, now: Date): Promise<boolean> {
    const factor = await this.prisma.adminMfaFactor.findUnique({
      where: { adminId_kind: { adminId, kind: 'totp' } },
      select: { id: true, confirmedAt: true, totpSecretCiphertext: true, totpLastStep: true },
    });
    if (!factor || factor.confirmedAt === null || factor.totpSecretCiphertext === null) {
      return false;
    }
    if (!this.key) throw unavailable();
    const secret = openTotpSecret(this.key, adminId, factor.totpSecretCiphertext);
    if (!secret) return false;
    const last = factor.totpLastStep === null ? null : Number(factor.totpLastStep);
    const step = verifyTotp(secret, code, now.getTime(), last);
    if (step === null) return false;
    // Compare-and-set on the step: two requests with the same code cannot both win.
    const { count } = await this.prisma.adminMfaFactor.updateMany({
      where: {
        id: factor.id,
        OR: [{ totpLastStep: null }, { totpLastStep: { lt: BigInt(step) } }],
      },
      data: { totpLastStep: BigInt(step), lastUsedAt: now },
    });
    return count === 1;
  }

  private async consumeRecoveryCode(adminId: string, code: string, now: Date): Promise<boolean> {
    const codeHash = hashRecoveryCode(code);
    if (!codeHash) return false;
    const { count } = await this.prisma.adminRecoveryCode.updateMany({
      where: { adminId, codeHash, usedAt: null },
      data: { usedAt: now },
    });
    return count === 1;
  }

  private async fail(adminId: string): Promise<never> {
    await this.throttle.recordFailure(adminId);
    throw new AdminMfaInvalidCodeError();
  }

  private requireKey(): AdminMfaEncryptionKey {
    if (!this.key) throw unavailable();
    return this.key;
  }
}

function alreadyEnrolled(): ApiException {
  return new ApiException(
    HttpStatus.CONFLICT,
    'ADMIN_MFA_ALREADY_ENROLLED',
    'This second factor is already enrolled.',
  );
}

type Tx = Prisma.TransactionClient;

async function replaceRecoveryCodes(tx: Tx, adminId: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  await tx.adminRecoveryCode.deleteMany({ where: { adminId } });
  await tx.adminRecoveryCode.createMany({
    data: codes.map((code) => ({ adminId, codeHash: hashRecoveryCode(code)! })),
  });
  return codes;
}
