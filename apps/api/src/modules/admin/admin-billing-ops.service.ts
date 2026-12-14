import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  CouponAdminError,
  PAYMENTS_RECONCILE_SCHEDULE,
  PlanCatalogError,
  PlanCatalogService,
  RECONCILE_POLICY,
  deactivateCouponIn,
  insertCouponIn,
  listCoupons,
  parseCouponTerms,
  type CouponListing,
  type CouponTerms,
} from '../billing/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  FAILED_PAYMENT_STATUSES,
  WEBHOOK_PROBLEM_STATUSES,
  draftPriceRows,
  draftRefusal,
  draftSpec,
  entitlementSummary,
  priceSummary,
} from './admin-billing-ops.policy.js';
import type {
  AdminChangeResult,
  AdminCouponCreateInput,
  AdminCouponDeactivateInput,
  AdminCouponView,
  AdminPlanDraftInput,
  AdminPlanVersionActionInput,
  AdminProblemPaymentView,
  AdminProblemPaymentsQuery,
  AdminReconciliationView,
  AdminWebhookEventView,
  AdminWebhookEventsQuery,
} from './admin-billing-ops.schemas.js';
import type { AdminPage, AdminPlanView } from './admin-billing.schemas.js';
import { AdminBillingService, type BillingActor } from './admin-billing.service.js';

type Tx = DatabaseTransaction;

/** Serialises coupon writes made through the admin API (transaction-scoped advisory lock). */
const COUPON_LOCK_NAME = 'habit:admin-coupons';
/** Serialises plan catalogue writes made through the admin API. */
const PLAN_LOCK_NAME = 'habit:admin-plan-catalog';
const DAY_MS = 86_400_000;

/**
 * Webhook columns an admin may see. Never `payload_sha256`, `payment_key` (our idempotency key
 * echoed back by the provider), `customer_ref`, `subscription_ref` or `related_refs`.
 */
const WEBHOOK_SELECT = {
  id: true,
  provider: true,
  providerEventId: true,
  providerRef: true,
  kind: true,
  purpose: true,
  status: true,
  errorCode: true,
  attempts: true,
  nextAttemptAt: true,
  amountMinor: true,
  currency: true,
  userId: true,
  paymentId: true,
  occurredAt: true,
  receivedAt: true,
  processedAt: true,
} as const satisfies Prisma.PaymentWebhookEventSelect;

/** Payment columns of the operations view. Never the idempotency key or the period end. */
const PROBLEM_PAYMENT_SELECT = {
  id: true,
  userId: true,
  provider: true,
  providerRef: true,
  purpose: true,
  status: true,
  amountMinor: true,
  refundedMinor: true,
  currency: true,
  failureCode: true,
  checkAttempts: true,
  nextCheckAt: true,
  createdAt: true,
  settledAt: true,
} as const satisfies Prisma.PaymentSelect;

const notFound = (what: string) => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', what);

const planEditRefused = (reason: string) =>
  new ApiException(
    HttpStatus.CONFLICT,
    'ADMIN_PLAN_EDIT_REFUSED',
    'This plan change is not possible now.',
    { reason },
  );

const couponRefused = (reason: string, message = 'This coupon change is not possible.') =>
  new ApiException(HttpStatus.CONFLICT, 'ADMIN_COUPON_REFUSED', message, { reason });

/** A refusal decided inside a transaction, answered (and audited) after it rolled back. */
class Refusal extends Error {
  constructor(
    readonly kind: 'plan' | 'coupon' | 'not_found',
    readonly reason: string,
    readonly target: { type: string; id: string } | null,
  ) {
    super(reason);
  }
}

function toCouponView(c: CouponListing): AdminCouponView {
  return { ...c };
}

/**
 * Billing administration part 2 (backlog P10-08, ADR-0095). The controller has already checked
 * the permission and, for writes, a fresh step-up (catalogue).
 *
 * - **Operations views** (`payments.read`): the reconciliation summary, webhook events that wait,
 *   failed or died, and failed / unreconciled payments — identifiers and normalised fields only,
 *   users by id. Every read is audited (`admin.billing.records_viewed`) before the answer leaves;
 *   a failed audit write fails the read (as for P10-07's user reads).
 * - **Coupons** (`coupons.read` / `coupons.write`): list, create, deactivate through the P9-09
 *   coupon functions; the coupon audit row and the admin audit record land in one transaction.
 *   Terms never change (database trigger); deactivation is one-way.
 * - **Plan draft versions** (`plans.write`): create a draft (a copy of the published version with
 *   the admin's changes), discard it, publish it — the previous published version is retired in
 *   the same transaction and keeps its subscribers; published prices never change (trigger).
 *
 * Idempotency: every write carries the admin's `requestKey`, recorded as `attemptId` in the audit
 * record. A retried request finds that record (under the area's advisory lock) and answers
 * `changed: false` without a second change or record. State repeats (deactivating an inactive
 * coupon) answer `changed: false` as well.
 */
@Injectable()
export class AdminBillingOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
    private readonly billing: AdminBillingService,
    private readonly catalog: PlanCatalogService,
  ) {}

  // ── Operations ──────────────────────────────────────────────────────────────────────────────

  async reconciliation(actor: BillingActor): Promise<AdminReconciliationView> {
    const now = new Date();
    const pendingBefore = new Date(now.getTime() - RECONCILE_POLICY.pendingAfterMs);
    const stuckBefore = new Date(now.getTime() - RECONCILE_POLICY.stuckAfterMs);
    const [
      pending,
      dueForCheck,
      unreconciled,
      oldest,
      failedLast7Days,
      stuck,
      failed,
      dead,
      received,
    ] = await Promise.all([
      this.prisma.payment.count({ where: { status: 'pending' } }),
      this.prisma.payment.count({
        where: {
          status: 'pending',
          createdAt: { lte: pendingBefore },
          checkAttempts: { lt: RECONCILE_POLICY.maxChecks },
          OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }],
        },
      }),
      this.prisma.payment.count({
        where: { status: 'pending', checkAttempts: { gte: RECONCILE_POLICY.maxChecks } },
      }),
      this.prisma.payment.findFirst({
        where: { status: 'pending' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { createdAt: true },
      }),
      this.prisma.payment.count({
        where: {
          status: { in: [...FAILED_PAYMENT_STATUSES] },
          updatedAt: { gte: new Date(now.getTime() - 7 * DAY_MS) },
        },
      }),
      this.prisma.paymentWebhookEvent.count({
        where: { status: 'received', receivedAt: { lt: stuckBefore } },
      }),
      this.prisma.paymentWebhookEvent.count({ where: { status: 'failed' } }),
      this.prisma.paymentWebhookEvent.count({ where: { status: 'dead' } }),
      this.prisma.paymentWebhookEvent.count({ where: { status: 'received' } }),
    ]);
    const view: AdminReconciliationView = {
      asOf: now.toISOString(),
      schedule: PAYMENTS_RECONCILE_SCHEDULE.cron,
      policy: {
        maxChecks: RECONCILE_POLICY.maxChecks,
        pendingAfterMinutes: RECONCILE_POLICY.pendingAfterMs / 60_000,
        webhookRetentionDays: RECONCILE_POLICY.webhookRetentionDays,
      },
      payments: {
        pending,
        dueForCheck,
        unreconciled,
        oldestPendingAt: oldest?.createdAt.toISOString() ?? null,
        failedLast7Days,
      },
      webhooks: { stuck, failed, dead, received },
    };
    await this.billing.recordRead(actor, {
      view: 'reconciliation',
      count: pending + failed + dead,
    });
    return view;
  }

  async webhookEvents(
    actor: BillingActor,
    query: AdminWebhookEventsQuery,
  ): Promise<AdminPage<AdminWebhookEventView>> {
    const statuses =
      query.status === 'problems' ? [...WEBHOOK_PROBLEM_STATUSES] : [query.status as string];
    const rows = await this.prisma.paymentWebhookEvent.findMany({
      where: {
        status: { in: statuses },
        ...(query.provider ? { provider: query.provider } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: WEBHOOK_SELECT,
    });
    const result = page(rows, query.limit, (r) => ({
      id: r.id,
      provider: r.provider,
      providerEventId: r.providerEventId,
      providerRef: r.providerRef,
      kind: r.kind,
      purpose: r.purpose,
      status: r.status,
      errorCode: r.errorCode,
      attempts: r.attempts,
      nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null,
      amountMinor: r.amountMinor === null ? null : Number(r.amountMinor),
      currency: r.currency,
      userId: r.userId,
      paymentId: r.paymentId,
      occurredAt: r.occurredAt.toISOString(),
      receivedAt: r.receivedAt.toISOString(),
      processedAt: r.processedAt?.toISOString() ?? null,
    }));
    await this.billing.recordRead(actor, {
      view: 'webhook_events',
      filter: query.status,
      provider: query.provider ?? null,
      count: result.items.length,
      page: query.cursor ? 'next' : 'first',
    });
    return result;
  }

  async problemPayments(
    actor: BillingActor,
    query: AdminProblemPaymentsQuery,
  ): Promise<AdminPage<AdminProblemPaymentView>> {
    const where: Prisma.PaymentWhereInput =
      query.state === 'failed'
        ? { status: { in: [...FAILED_PAYMENT_STATUSES] } }
        : query.state === 'unreconciled'
          ? { status: 'pending', checkAttempts: { gte: RECONCILE_POLICY.maxChecks } }
          : { status: 'pending' };
    const rows = await this.prisma.payment.findMany({
      where: {
        ...where,
        ...(query.provider ? { provider: query.provider } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: PROBLEM_PAYMENT_SELECT,
    });
    const result = page(rows, query.limit, (r) => ({
      id: r.id,
      userId: r.userId,
      provider: r.provider,
      providerRef: r.providerRef,
      purpose: r.purpose,
      status: r.status,
      amountMinor: Number(r.amountMinor),
      refundedMinor: Number(r.refundedMinor),
      currency: r.currency,
      failureCode: r.failureCode,
      checkAttempts: r.checkAttempts,
      nextCheckAt: r.nextCheckAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      settledAt: r.settledAt?.toISOString() ?? null,
    }));
    await this.billing.recordRead(actor, {
      view: 'problem_payments',
      filter: query.state,
      provider: query.provider ?? null,
      count: result.items.length,
      page: query.cursor ? 'next' : 'first',
    });
    return result;
  }

  // ── Coupons ─────────────────────────────────────────────────────────────────────────────────

  async coupons(): Promise<AdminCouponView[]> {
    return (await listCoupons(this.prisma)).map(toCouponView);
  }

  async createCoupon(
    actor: BillingActor,
    input: AdminCouponCreateInput,
  ): Promise<AdminChangeResult<AdminCouponView>> {
    const { reason, requestKey, ...rest } = input;
    let terms: CouponTerms;
    try {
      terms = parseCouponTerms(rest);
    } catch (error) {
      if (error instanceof CouponAdminError) {
        await this.refused('admin.billing.coupon_created', actor, null, 'invalid_input', input);
        throw couponRefused('invalid_input', error.message);
      }
      throw error;
    }
    let outcome: { id: string; changed: boolean };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await lock(tx, COUPON_LOCK_NAME);
        const replay = await this.replayOf(tx, 'admin.billing.coupon_created', requestKey);
        if (replay !== null) {
          const existing = await tx.coupon.findUnique({
            where: { id: replay },
            select: { code: true },
          });
          if (existing?.code !== terms.code) {
            throw new Refusal('coupon', 'request_key_reused', null);
          }
          return { id: replay, changed: false };
        }
        let created: { id: string };
        try {
          created = await insertCouponIn(tx, terms, actorName(actor), { attemptId: requestKey });
        } catch (error) {
          if (error instanceof CouponAdminError) throw new Refusal('coupon', error.code, null);
          throw error;
        }
        await this.audit(tx, 'admin.billing.coupon_created', actor, {
          target: { type: 'coupon', id: created.id },
          details: {
            reason,
            attemptId: requestKey,
            coupon: terms.code,
            kind: terms.kind,
            percentOff: terms.percentOff,
            amountOffIrr: terms.amountOffIrr,
            amountOffUsd: terms.amountOffUsd,
            plans: terms.planKeys.join(',') || 'any',
            intervals: terms.intervals.join(',') || 'any',
            validFrom: terms.validFrom,
            validUntil: terms.validUntil,
            maxRedemptions: terms.maxRedemptions,
            perUserLimit: terms.perUserLimit,
            firstTimeOnly: terms.firstTimeOnly,
          },
          before: { exists: false },
          after: { exists: true, active: true },
        });
        return { id: created.id, changed: true };
      });
    } catch (error) {
      if (error instanceof Refusal) {
        await this.refused('admin.billing.coupon_created', actor, null, error.reason, input);
        throw couponRefused(error.reason);
      }
      throw error;
    }
    return { changed: outcome.changed, item: await this.coupon(outcome.id) };
  }

  async deactivateCoupon(
    actor: BillingActor,
    couponId: string,
    input: AdminCouponDeactivateInput,
  ): Promise<AdminChangeResult<AdminCouponView>> {
    const now = new Date();
    let changed: boolean;
    try {
      changed = await this.prisma.$transaction(async (tx) => {
        await lock(tx, COUPON_LOCK_NAME);
        let result: { changed: boolean };
        try {
          result = await deactivateCouponIn(tx, couponId, actorName(actor), input.reason, now);
        } catch (error) {
          if (error instanceof CouponAdminError && error.code === 'not_found') {
            throw new Refusal('not_found', 'not_found', null);
          }
          throw error;
        }
        if (!result.changed) return false; // already inactive: nothing written
        await this.audit(tx, 'admin.billing.coupon_deactivated', actor, {
          target: { type: 'coupon', id: couponId },
          details: { reason: input.reason, attemptId: input.requestKey },
          before: { active: true },
          after: { active: false },
        });
        return true;
      });
    } catch (error) {
      if (error instanceof Refusal) throw notFound('No such coupon.');
      throw error;
    }
    return { changed, item: await this.coupon(couponId) };
  }

  private async coupon(id: string): Promise<AdminCouponView> {
    const found = (await listCoupons(this.prisma)).find((c) => c.id === id);
    if (!found) throw notFound('No such coupon.');
    return toCouponView(found);
  }

  // ── Plan draft versions ─────────────────────────────────────────────────────────────────────

  async createDraft(
    actor: BillingActor,
    planKey: string,
    input: AdminPlanDraftInput,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    let changed: boolean;
    try {
      changed = await this.prisma.$transaction(async (tx) => {
        await lock(tx, PLAN_LOCK_NAME);
        if (await this.replayOf(tx, 'admin.billing.plan_draft_created', input.requestKey)) {
          return false;
        }
        const plan = await tx.plan.findUnique({ where: { key: planKey }, select: { id: true } });
        if (!plan) throw new Refusal('not_found', 'plan_not_found', null);
        const target = { type: 'plan', id: plan.id };
        const versions = await tx.planVersion.findMany({
          where: { planId: plan.id },
          orderBy: { version: 'desc' },
          include: { entitlements: true, prices: true },
        });
        if (versions.some((v) => v.status === 'draft')) {
          throw new Refusal('plan', 'draft_exists', target);
        }
        const base = versions.find((v) => v.status === 'published') ?? versions[0] ?? null;
        const spec = draftSpec(base, input);
        const refusal = draftRefusal(planKey, spec);
        if (refusal !== null) throw new Refusal('plan', refusal, target);
        let created: { id: string; version: number };
        try {
          created = await this.catalog.createDraftVersion(
            planKey,
            {
              ...(input.notes ? { notes: input.notes } : {}),
              entitlements: spec.entitlements,
              prices: draftPriceRows(spec.prices),
            },
            tx,
          );
        } catch (error) {
          if (error instanceof PlanCatalogError) throw new Refusal('plan', error.reason, target);
          throw error;
        }
        await this.audit(tx, 'admin.billing.plan_draft_created', actor, {
          target,
          details: {
            reason: input.reason,
            attemptId: input.requestKey,
            plan: planKey,
            versionId: created.id,
            version: created.version,
            basedOn: base?.version ?? null,
            prices: priceSummary(spec.prices),
            entitlementChanges: entitlementSummary(input.entitlements ?? {}),
          },
          before: { draft: null },
          after: { draft: created.version },
        });
        return true;
      });
    } catch (error) {
      throw await this.planRefusal(error, 'admin.billing.plan_draft_created', actor, input);
    }
    return { changed, item: await this.planView(planKey) };
  }

  async discardDraft(
    actor: BillingActor,
    versionId: string,
    input: AdminPlanVersionActionInput,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    let outcome: { changed: boolean; planKey: string };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await lock(tx, PLAN_LOCK_NAME);
        const version = await tx.planVersion.findUnique({
          where: { id: versionId },
          select: {
            id: true,
            version: true,
            status: true,
            planId: true,
            plan: { select: { key: true } },
          },
        });
        if (!version) {
          const replay = await this.replayOf(
            tx,
            'admin.billing.plan_draft_discarded',
            input.requestKey,
          );
          if (replay === null) throw new Refusal('not_found', 'version_not_found', null);
          const plan = await tx.plan.findUnique({ where: { id: replay }, select: { key: true } });
          if (!plan) throw new Refusal('not_found', 'version_not_found', null);
          return { changed: false, planKey: plan.key };
        }
        const target = { type: 'plan', id: version.planId };
        if (version.status !== 'draft') throw new Refusal('plan', 'not_draft', target);
        // Cascades to its entitlements and prices (allowed for a draft by the triggers).
        await tx.planVersion.delete({ where: { id: version.id } });
        await this.audit(tx, 'admin.billing.plan_draft_discarded', actor, {
          target,
          details: {
            reason: input.reason,
            attemptId: input.requestKey,
            plan: version.plan.key,
            versionId: version.id,
            version: version.version,
          },
          before: { draft: version.version },
          after: { draft: null },
        });
        return { changed: true, planKey: version.plan.key };
      });
    } catch (error) {
      throw await this.planRefusal(error, 'admin.billing.plan_draft_discarded', actor, input);
    }
    return { changed: outcome.changed, item: await this.planView(outcome.planKey) };
  }

  async publish(
    actor: BillingActor,
    versionId: string,
    input: AdminPlanVersionActionInput,
  ): Promise<AdminChangeResult<AdminPlanView>> {
    const now = new Date();
    let outcome: { changed: boolean; planKey: string };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await lock(tx, PLAN_LOCK_NAME);
        const version = await tx.planVersion.findUnique({
          where: { id: versionId },
          include: { plan: { select: { key: true } }, prices: true },
        });
        if (!version) throw new Refusal('not_found', 'version_not_found', null);
        const target = { type: 'plan', id: version.planId };
        if (version.status !== 'draft') {
          if (await this.replayOf(tx, 'admin.billing.plan_version_published', input.requestKey)) {
            return { changed: false, planKey: version.plan.key };
          }
          throw new Refusal('plan', 'not_draft', target);
        }
        const previous = await tx.planVersion.findFirst({
          where: { planId: version.planId, status: 'published' },
          include: { prices: true },
        });
        await this.catalog.publishVersionIn(tx, version.id, now);
        await this.audit(tx, 'admin.billing.plan_version_published', actor, {
          target,
          details: {
            reason: input.reason,
            attemptId: input.requestKey,
            plan: version.plan.key,
            versionId: version.id,
            version: version.version,
            retiredVersion: previous?.version ?? null,
          },
          before: {
            publishedVersion: previous?.version ?? null,
            prices: previous ? priceSummary(previous.prices) : 'none',
          },
          after: { publishedVersion: version.version, prices: priceSummary(version.prices) },
        });
        return { changed: true, planKey: version.plan.key };
      });
    } catch (error) {
      throw await this.planRefusal(error, 'admin.billing.plan_version_published', actor, input);
    }
    return { changed: outcome.changed, item: await this.planView(outcome.planKey) };
  }

  private async planView(planKey: string): Promise<AdminPlanView> {
    const plan = (await this.billing.plans()).find((p) => p.key === planKey);
    if (!plan) throw notFound('No such plan.');
    return plan;
  }

  /** Maps a plan write failure to its HTTP error, auditing a refusal (best effort). */
  private async planRefusal(
    error: unknown,
    action: AdminAuditAction,
    actor: BillingActor,
    input: { reason: string; requestKey: string },
  ): Promise<unknown> {
    if (!(error instanceof Refusal)) return error;
    if (error.kind === 'not_found') {
      return notFound(error.reason === 'plan_not_found' ? 'No such plan.' : 'No such version.');
    }
    await this.refused(action, actor, error.target, error.reason, input);
    return planEditRefused(error.reason);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  /**
   * The target id of the successful audit record this request already wrote (its `attemptId`),
   * or null. Called under the area's advisory lock, so a concurrent retry waits for the first
   * attempt to commit and then finds its record.
   */
  private async replayOf(
    tx: Tx,
    action: AdminAuditAction,
    requestKey: string,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<{ target_id: string | null }[]>`
      SELECT target_id FROM admin_audit_events
       WHERE action = ${action} AND outcome = 'success' AND details ->> 'attemptId' = ${requestKey}
       LIMIT 1`;
    const row = rows[0];
    return row ? (row.target_id ?? '') : null;
  }

  private audit(
    tx: Tx,
    action: AdminAuditAction,
    actor: BillingActor,
    event: {
      target: { type: string; id: string };
      details: AdminAuditPayload;
      before: AdminAuditPayload;
      after: AdminAuditPayload;
    },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: event.target,
        details: { ...event.details, actorRole: actor.role },
        before: event.before,
        after: event.after,
      },
      tx,
    );
  }

  private refused(
    action: AdminAuditAction,
    actor: BillingActor,
    target: { type: string; id: string } | null,
    refusal: string,
    input: { reason: string; requestKey: string },
  ): Promise<void> {
    return this.auditLog.recordBestEffort({
      action,
      outcome: 'refused',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target,
      details: {
        refusal,
        reason: input.reason,
        attemptId: input.requestKey,
        actorRole: actor.role,
      },
    });
  }
}

/** The coupon `created_by` / audit actor of an admin: `admin:<adminId>` (no e-mail). */
function actorName(actor: BillingActor): string {
  return `admin:${actor.adminId}`;
}

async function lock(tx: Tx, name: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}

function page<R extends { id: string }, V>(
  rows: R[],
  limit: number,
  view: (row: R) => V,
): AdminPage<V> {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items: items.map(view), nextCursor: more ? items[items.length - 1]!.id : null };
}
