import type { PrismaClient } from '../../generated/prisma/client.js';
import { recordAdminAudit } from './admin-audit.js';
import {
  ENROLMENT_TOKEN_TTL_MAX_MINUTES,
  ENROLMENT_TOKEN_TTL_MIN_MINUTES,
  generateEnrolmentToken,
  hashEnrolmentToken,
} from './enrolment-token.js';

/**
 * Owner bootstrap (backlog P10-02, SECURITY.md §2, ADR-0085) — called only by the operator CLI
 * (`bootstrap-owner.cli.ts`); no HTTP route reaches it.
 *
 * - **Refuses if any Owner exists** (pending, active or disabled): it can never be used to take
 *   over an installation. Concurrent runs are serialised by a transaction-scoped PostgreSQL
 *   advisory lock, and the check and the insert run under it, so two runs cannot create two
 *   Owners.
 * - Creates a `pending` Owner **without a password** and a single-use enrolment token (256 bits,
 *   only its hash stored, expires in at most 30 minutes). The token is returned to the CLI, which
 *   prints it once; enrolment (`AdminEnrolmentService`) sets the password, enrols TOTP, issues
 *   recovery codes and only then activates the Owner. **No code path sets a known password.**
 * - Every attempt — created or refused — is recorded in `admin_audit_events`
 *   (`admin.owner.bootstrap`) with the operator and host.
 *
 * `reissueOwnerEnrolment` gives a still-`pending` Owner that never finished enrolment (no
 * password, no factor, no live token) a new token — after an expired token, or as the last step of
 * the documented break-glass reset (docs/runbooks/admin-break-glass.md). Same lock, same audit.
 */

/**
 * Session-independent advisory lock key of every owner-bootstrap write (`hashtextextended`) —
 * also taken by admin management (P10-04), so identity creation and role changes serialise.
 */
export const ADMIN_IDENTITY_LOCK_NAME = 'habit/admin-owner-bootstrap';
const LOCK_NAME = ADMIN_IDENTITY_LOCK_NAME;

export interface OperatorContext {
  /** OS user running the CLI (`SUDO_USER` when elevated). */
  readonly operator: string;
  readonly host: string | null;
  readonly pid: number;
}

export interface BootstrapInput {
  /** Normalised admin address (trimmed, lower case). */
  readonly email: string;
  readonly ttlMinutes: number;
  readonly context: OperatorContext;
  readonly now?: Date;
}

export type BootstrapRefusal =
  | 'owner_exists'
  | 'email_in_use'
  | 'no_owner'
  | 'email_mismatch'
  | 'owner_not_pending'
  | 'token_still_valid';

export type BootstrapResult =
  | {
      readonly kind: 'issued';
      readonly adminId: string;
      readonly token: string;
      readonly expiresAt: Date;
    }
  | { readonly kind: 'refused'; readonly reason: BootstrapRefusal };

function assertTtl(ttlMinutes: number): void {
  if (
    !Number.isInteger(ttlMinutes) ||
    ttlMinutes < ENROLMENT_TOKEN_TTL_MIN_MINUTES ||
    ttlMinutes > ENROLMENT_TOKEN_TTL_MAX_MINUTES
  ) {
    throw new RangeError(
      `The enrolment lifetime must be ${ENROLMENT_TOKEN_TTL_MIN_MINUTES}–${ENROLMENT_TOKEN_TTL_MAX_MINUTES} minutes.`,
    );
  }
}

const operatorActor = (context: OperatorContext) =>
  ({ type: 'operator', label: context.operator, host: context.host }) as const;

/** Creates the pending Owner and its enrolment token, or refuses (both audited). */
export async function bootstrapOwner(
  db: PrismaClient,
  input: BootstrapInput,
): Promise<BootstrapResult> {
  assertTtl(input.ttlMinutes);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);
  const token = generateEnrolmentToken();
  const tokenHash = hashEnrolmentToken(token)!;
  const actor = operatorActor(input.context);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_NAME}, 0))`;
    const existing = await tx.adminIdentity.findFirst({
      where: { role: 'owner' },
      select: { id: true },
    });
    let reason: BootstrapRefusal | null = existing ? 'owner_exists' : null;
    if (!reason) {
      const taken = await tx.adminIdentity.findUnique({
        where: { email: input.email },
        select: { id: true },
      });
      if (taken) reason = 'email_in_use';
    }
    if (reason) {
      await recordAdminAudit(tx, {
        action: 'admin.owner.bootstrap',
        outcome: 'refused',
        actor,
        targetAdminId: existing?.id ?? null,
        details: { reason, pid: input.context.pid },
      });
      return { kind: 'refused', reason } as const;
    }
    const owner = await tx.adminIdentity.create({
      data: { email: input.email, role: 'owner', status: 'pending', passwordHash: null },
      select: { id: true },
    });
    await tx.adminEnrolmentToken.create({
      data: { adminId: owner.id, tokenHash, createdAt: now, expiresAt },
      select: { id: true },
    });
    await recordAdminAudit(tx, {
      action: 'admin.owner.bootstrap',
      outcome: 'success',
      actor,
      targetAdminId: owner.id,
      details: { ttlMinutes: input.ttlMinutes, pid: input.context.pid },
    });
    return { kind: 'issued', adminId: owner.id, token, expiresAt } as const;
  });
}

/**
 * Issues a new enrolment token for the Owner when it is still `pending`, has no password and no
 * confirmed factor, its address matches, and no unexpired unused token exists; otherwise refuses
 * (both audited as `admin.owner.enrolment_reissued`).
 */
export async function reissueOwnerEnrolment(
  db: PrismaClient,
  input: BootstrapInput,
): Promise<BootstrapResult> {
  assertTtl(input.ttlMinutes);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);
  const token = generateEnrolmentToken();
  const tokenHash = hashEnrolmentToken(token)!;
  const actor = operatorActor(input.context);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_NAME}, 0))`;
    const owners = await tx.adminIdentity.findMany({
      where: { role: 'owner' },
      select: {
        id: true,
        email: true,
        status: true,
        passwordHash: true,
        _count: { select: { mfaFactors: { where: { confirmedAt: { not: null } } } } },
      },
      take: 2,
    });
    const owner = owners.length === 1 ? owners[0]! : null;
    let reason: BootstrapRefusal | null = null;
    if (!owner) reason = 'no_owner';
    else if (owner.email.toLowerCase() !== input.email.toLowerCase()) reason = 'email_mismatch';
    else if (
      owner.status !== 'pending' ||
      owner.passwordHash !== null ||
      owner._count.mfaFactors > 0
    ) {
      reason = 'owner_not_pending';
    } else {
      const live = await tx.adminEnrolmentToken.count({
        where: { adminId: owner.id, usedAt: null, expiresAt: { gt: now } },
      });
      if (live > 0) reason = 'token_still_valid';
    }
    if (reason || !owner) {
      const refusal = reason ?? 'no_owner';
      await recordAdminAudit(tx, {
        action: 'admin.owner.enrolment_reissued',
        outcome: 'refused',
        actor,
        targetAdminId: owner?.id ?? null,
        details: { reason: refusal, pid: input.context.pid },
      });
      return { kind: 'refused', reason: refusal } as const;
    }
    await tx.adminEnrolmentToken.create({
      data: { adminId: owner.id, tokenHash, createdAt: now, expiresAt },
      select: { id: true },
    });
    await recordAdminAudit(tx, {
      action: 'admin.owner.enrolment_reissued',
      outcome: 'success',
      actor,
      targetAdminId: owner.id,
      details: { ttlMinutes: input.ttlMinutes, pid: input.context.pid },
    });
    return { kind: 'issued', adminId: owner.id, token, expiresAt } as const;
  });
}
