import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';

/**
 * The admin domain's append-only audit trail (backlog P10-02, ADR-0085) — the minimal record
 * P10-05's admin audit log extends (more actions, a viewer, retention). Rows are never updated or
 * deleted (database trigger). A record never carries a token, password, TOTP secret or code, and
 * names identities by id only.
 */
export type AdminAuditAction =
  | 'admin.owner.bootstrap'
  | 'admin.owner.enrolment_reissued'
  | 'admin.enrolment.completed'
  // P10-04 (ADR-0086): admin management and step-up.
  | 'admin.admins.invited'
  | 'admin.admins.invitation_reissued'
  | 'admin.admins.role_changed'
  | 'admin.admins.disabled'
  | 'admin.admins.enabled'
  | 'admin.auth.step_up';

export type AdminAuditActor =
  | { readonly type: 'operator'; readonly label: string; readonly host: string | null }
  | { readonly type: 'admin'; readonly adminId: string }
  | { readonly type: 'system' };

export interface AdminAuditEventInput {
  readonly action: AdminAuditAction;
  readonly outcome: 'success' | 'refused';
  readonly actor: AdminAuditActor;
  readonly targetAdminId?: string | null;
  /** Non-secret context (reason codes, lifetimes, process id). */
  readonly details?: Record<string, string | number | boolean | null>;
}

type AuditWriter = Pick<PrismaClient, 'adminAuditEvent'> | Prisma.TransactionClient;

const clip = (value: string, max: number): string => {
  const chars = Array.from(value.trim());
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
};

/** Appends one audit record (inside the caller's transaction when given one). */
export async function recordAdminAudit(
  db: AuditWriter,
  event: AdminAuditEventInput,
): Promise<void> {
  const actor = event.actor;
  const label = actor.type === 'operator' ? clip(actor.label, 200) || 'unknown' : null;
  const host = actor.type === 'operator' && actor.host ? clip(actor.host, 255) || null : null;
  await db.adminAuditEvent.create({
    data: {
      action: event.action,
      outcome: event.outcome,
      actorType: actor.type,
      actorAdminId: actor.type === 'admin' ? actor.adminId : null,
      actorLabel: label,
      targetAdminId: event.targetAdminId ?? null,
      host,
      details: event.details ?? {},
    },
    select: { id: true },
  });
}
