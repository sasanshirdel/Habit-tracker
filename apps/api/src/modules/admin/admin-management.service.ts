import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import type { AdminIdentityStatus, AdminRole, Prisma } from '../../generated/prisma/client.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  managementRefusal,
  type AdminManagementRefusal,
  type AdminRoleName,
} from './admin-rbac.js';
import {
  ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES,
  generateEnrolmentToken,
  hashEnrolmentToken,
} from './enrolment-token.js';
import { ADMIN_IDENTITY_LOCK_NAME } from './owner-bootstrap.js';

/** An admin identity as the management routes show it (never a hash, secret or token). */
export interface AdminSummary {
  readonly id: string;
  readonly email: string;
  readonly role: AdminRole;
  readonly status: AdminIdentityStatus;
  readonly mfaEnrolled: boolean;
  readonly createdAt: Date;
}

/** The admin acting (from the request's admin principal and its current role). */
export interface AdminActor {
  readonly adminId: string;
  readonly role: AdminRoleName;
}

export interface IssuedInvitation {
  readonly admin: AdminSummary;
  /** Single-use enrolment token — returned once, only its SHA-256 is stored. */
  readonly token: string;
  readonly expiresAt: Date;
}

type Tx = Prisma.TransactionClient;

const SUMMARY_SELECT = {
  id: true,
  email: true,
  role: true,
  status: true,
  createdAt: true,
  _count: { select: { mfaFactors: { where: { confirmedAt: { not: null } } } } },
} as const;

type SummaryRow = Prisma.AdminIdentityGetPayload<{ select: typeof SUMMARY_SELECT }>;

const toSummary = (row: SummaryRow): AdminSummary => ({
  id: row.id,
  email: row.email,
  role: row.role,
  status: row.status,
  mfaEnrolled: row._count.mfaFactors > 0,
  createdAt: row.createdAt,
});

const notFound = () => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found.');
const stateConflict = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    'ADMIN_STATE_CONFLICT',
    'This admin is not in a state that allows the change.',
  );

/** What a management write changed, for its audit record (state redacted on write). */
interface AuditedChange {
  readonly details: AdminAuditPayload;
  readonly before?: AdminAuditPayload | null;
  readonly after?: AdminAuditPayload | null;
}

/** A refused management action: audited, then answered. */
class RefusedManagement extends Error {
  constructor(readonly reason: AdminManagementRefusal) {
    super(reason);
  }
}

/**
 * Admin management (backlog P10-04, ADR-0086): list admins, invite one through the same
 * single-use enrolment flow as the Owner bootstrap (P10-02), re-issue an invitation, change a
 * role, disable and re-enable. The routes declare the permissions (`admins.read`,
 * `admins.invite`, `admins.roles.change` — Owner only —, `admins.disable`); every write also needs
 * a fresh step-up (catalogue) and is decided here by the role hierarchy:
 *
 * - **No escalation**: an admin may invite, change or disable only identities whose role ranks
 *   strictly below their own, to roles strictly below their own; `owner` is never granted over
 *   HTTP (403 `ADMIN_ROLE_ESCALATION`). Only an Owner may touch an Owner.
 * - **Last Owner**: demoting or disabling an active Owner is refused while no other active Owner
 *   would remain (409 `ADMIN_LAST_OWNER`).
 *
 * Every write runs in one transaction under the admin-identity advisory lock (the bootstrap's),
 * so concurrent changes cannot together remove the last Owner, and records an
 * `admin_audit_events` row in the same transaction; refusals by the rules above are audited as
 * `refused`. A role change or disable applies on the target's next request (sessions are
 * re-checked on every request). Invited identities are `pending` without a password until they
 * complete enrolment (`/api/v1/admin/enrolment`) with the token.
 */
@Injectable()
export class AdminManagementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
  ) {}

  async list(): Promise<AdminSummary[]> {
    const rows = await this.prisma.adminIdentity.findMany({
      select: SUMMARY_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 500,
    });
    return rows.map(toSummary);
  }

  async invite(
    actor: AdminActor,
    input: { email: string; role: AdminRoleName },
    now = new Date(),
  ): Promise<IssuedInvitation> {
    const refusal = managementRefusal(actor.role, input.role, input.role);
    if (refusal) {
      await this.audit(this.prisma, 'admin.admins.invited', actor, null, 'refused', {
        reason: refusal,
        role: input.role,
      });
      throw escalation();
    }
    const token = generateEnrolmentToken();
    const tokenHash = hashEnrolmentToken(token)!;
    const ttlMinutes = ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES;
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
    const created = await this.locked(actor, async (tx) => {
      const taken = await tx.adminIdentity.findUnique({
        where: { email: input.email },
        select: { id: true },
      });
      if (taken) return null;
      const admin = await tx.adminIdentity.create({
        data: { email: input.email, role: input.role, status: 'pending', passwordHash: null },
        select: SUMMARY_SELECT,
      });
      await tx.adminEnrolmentToken.create({
        data: { adminId: admin.id, tokenHash, createdAt: now, expiresAt },
        select: { id: true },
      });
      await this.audit(
        tx,
        'admin.admins.invited',
        actor,
        admin.id,
        'success',
        { role: input.role, ttlMinutes },
        { before: null, after: { role: input.role, status: 'pending' } },
      );
      return admin;
    });
    if (!created) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'ADMIN_EMAIL_IN_USE',
        'This address already belongs to an admin.',
      );
    }
    return { admin: toSummary(created), token, expiresAt };
  }

  /**
   * A new enrolment token for a still-`pending` invitee; earlier unspent tokens stop working
   * (their expiry is moved to now).
   */
  async reissueInvitation(
    actor: AdminActor,
    targetId: string,
    now = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = generateEnrolmentToken();
    const tokenHash = hashEnrolmentToken(token)!;
    const ttlMinutes = ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES;
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
    await this.mutate('admin.admins.invitation_reissued', actor, targetId, async (tx, target) => {
      const refusal = managementRefusal(actor.role, target.role, target.role);
      if (refusal) throw new RefusedManagement(refusal);
      if (target.status !== 'pending') throw stateConflict();
      await tx.adminEnrolmentToken.updateMany({
        where: { adminId: target.id, usedAt: null, expiresAt: { gt: now }, createdAt: { lt: now } },
        data: { expiresAt: now },
      });
      await tx.adminEnrolmentToken.create({
        data: { adminId: target.id, tokenHash, createdAt: now, expiresAt },
        select: { id: true },
      });
      return { details: { ttlMinutes } };
    });
    return { token, expiresAt };
  }

  async changeRole(
    actor: AdminActor,
    targetId: string,
    role: AdminRoleName,
  ): Promise<AdminSummary> {
    return this.mutate('admin.admins.role_changed', actor, targetId, async (tx, target) => {
      if (target.role === role) return null;
      const refusal = managementRefusal(actor.role, target.role, role);
      if (refusal) throw new RefusedManagement(refusal);
      if (target.role === 'owner' && target.status === 'active') {
        await assertAnotherActiveOwner(tx, target.id);
      }
      await tx.adminIdentity.update({ where: { id: target.id }, data: { role } });
      return {
        details: { from: target.role, to: role },
        before: { role: target.role },
        after: { role },
      };
    });
  }

  /**
   * Disables an active or pending identity: its open sessions are revoked (`admin_disabled`) and
   * its unspent enrolment tokens stop working.
   */
  async disable(actor: AdminActor, targetId: string, now = new Date()): Promise<AdminSummary> {
    return this.mutate('admin.admins.disabled', actor, targetId, async (tx, target) => {
      if (target.status === 'disabled') return null;
      const refusal = managementRefusal(actor.role, target.role, null);
      if (refusal) throw new RefusedManagement(refusal);
      if (target.role === 'owner' && target.status === 'active') {
        await assertAnotherActiveOwner(tx, target.id);
      }
      await tx.adminIdentity.update({ where: { id: target.id }, data: { status: 'disabled' } });
      await tx.adminSession.updateMany({
        where: { adminId: target.id, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'admin_disabled' },
      });
      await tx.adminEnrolmentToken.updateMany({
        where: { adminId: target.id, usedAt: null, expiresAt: { gt: now }, createdAt: { lt: now } },
        data: { expiresAt: now },
      });
      return {
        details: { from: target.status },
        before: { status: target.status },
        after: { status: 'disabled' },
      };
    });
  }

  /** Re-enables a disabled identity that finished enrolment (password and a confirmed factor). */
  async enable(actor: AdminActor, targetId: string): Promise<AdminSummary> {
    return this.mutate('admin.admins.enabled', actor, targetId, async (tx, target) => {
      if (target.status === 'active') return null;
      const refusal = managementRefusal(actor.role, target.role, null);
      if (refusal) throw new RefusedManagement(refusal);
      const { count } = await tx.adminIdentity.updateMany({
        where: {
          id: target.id,
          status: 'disabled',
          passwordHash: { not: null },
          mfaFactors: { some: { confirmedAt: { not: null } } },
        },
        data: { status: 'active' },
      });
      if (count !== 1) throw stateConflict();
      return { details: {}, before: { status: 'disabled' }, after: { status: 'active' } };
    });
  }

  /**
   * Runs one management write on `targetId` under the lock. `change` returns the audit details,
   * or `null` for a no-op (nothing written, nothing audited). A {@link RefusedManagement} is
   * audited as `refused` (outside the rolled-back transaction) and answered.
   */
  private async mutate(
    action: AdminAuditAction,
    actor: AdminActor,
    targetId: string,
    change: (
      tx: Tx,
      target: { id: string; role: AdminRoleName; status: AdminIdentityStatus },
    ) => Promise<AuditedChange | null>,
  ): Promise<AdminSummary> {
    try {
      return await this.locked(actor, async (tx) => {
        const target = await tx.adminIdentity.findUnique({
          where: { id: targetId },
          select: { id: true, role: true, status: true },
        });
        if (!target) throw notFound();
        const changed = await change(tx, target);
        if (changed) {
          await this.audit(tx, action, actor, target.id, 'success', changed.details, changed);
        }
        const row = await tx.adminIdentity.findUniqueOrThrow({
          where: { id: target.id },
          select: SUMMARY_SELECT,
        });
        return toSummary(row);
      });
    } catch (error) {
      if (!(error instanceof RefusedManagement)) throw error;
      await this.audit(this.prisma, action, actor, targetId, 'refused', { reason: error.reason });
      throw error.reason === 'last_owner'
        ? new ApiException(
            HttpStatus.CONFLICT,
            'ADMIN_LAST_OWNER',
            'The last active Owner cannot be demoted or disabled.',
          )
        : escalation();
    }
  }

  /**
   * Runs `work` in a transaction under the admin-identity lock, after re-reading the actor under
   * it: an actor disabled or re-roled since the request was authorised is refused.
   */
  private locked<T>(actor: AdminActor, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ADMIN_IDENTITY_LOCK_NAME}, 0))`;
      const current = await tx.adminIdentity.findUnique({
        where: { id: actor.adminId },
        select: { role: true, status: true },
      });
      if (current?.status !== 'active' || current.role !== actor.role) {
        throw new ApiException(
          HttpStatus.FORBIDDEN,
          'ADMIN_PERMISSION_DENIED',
          'Your admin role does not allow this action.',
        );
      }
      return work(tx);
    });
  }

  private audit(
    db: Tx | PrismaService,
    action: AdminAuditAction,
    actor: AdminActor,
    targetAdminId: string | null,
    outcome: 'success' | 'refused',
    details: AdminAuditPayload,
    state?: { before?: AdminAuditPayload | null; after?: AdminAuditPayload | null },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome,
        actor: { type: 'admin', adminId: actor.adminId },
        targetAdminId,
        details: { ...details, actorRole: actor.role },
        before: state?.before ?? null,
        after: state?.after ?? null,
      },
      db === this.prisma ? undefined : (db as Tx),
    );
  }
}

function escalation(): ApiException {
  return new ApiException(
    HttpStatus.FORBIDDEN,
    'ADMIN_ROLE_ESCALATION',
    'You cannot grant or change a role at or above your own.',
  );
}

async function assertAnotherActiveOwner(tx: Tx, targetId: string): Promise<void> {
  const others = await tx.adminIdentity.count({
    where: { role: 'owner', status: 'active', id: { not: targetId } },
  });
  if (others === 0) throw new RefusedManagement('last_owner');
}
