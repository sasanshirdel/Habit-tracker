import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { PaymentRegistry } from '@habit/payments';
import {
  DEFAULT_PLAN_KEY,
  LIVE_PLAN_ASSIGNMENT_STATUSES,
  type PlanAssignmentStatus,
} from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  PAYMENT_REGISTRY,
  SubscriptionLifecycleService,
  SubscriptionTransitionError,
} from '../billing/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import { gatewayViews, grantPeriodEnd, revokeRefusal } from './admin-billing.policy.js';
import { exactUserQuery } from './admin-users.policy.js';
import type {
  AdminBillingAccountView,
  AdminBillingUserLookup,
  AdminGatewayView,
  AdminPage,
  AdminPaymentView,
  AdminPaymentsQuery,
  AdminPlanGrantInput,
  AdminPlanRevokeInput,
  AdminPlanView,
  AdminSubscriptionView,
  AdminSubscriptionsQuery,
  AdminSwitchableProvider,
} from './admin-billing.schemas.js';

type Tx = DatabaseTransaction;

/** Serialises gateway switch writes (one advisory lock, transaction-scoped). */
const GATEWAY_SWITCH_LOCK_NAME = 'habit:payment-gateway-switches';
/** Rows of each history list in the per-user account view. */
const ACCOUNT_HISTORY = 20;

export interface BillingActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

const SUBSCRIPTION_SELECT = {
  id: true,
  userId: true,
  status: true,
  source: true,
  renewal: true,
  startsAt: true,
  endsAt: true,
  graceEndsAt: true,
  updatedAt: true,
  planVersion: { select: { version: true, plan: { select: { key: true } } } },
} as const satisfies Prisma.UserPlanAssignmentSelect;

type SubscriptionRow = Prisma.UserPlanAssignmentGetPayload<{ select: typeof SUBSCRIPTION_SELECT }>;

const PAYMENT_SELECT = {
  id: true,
  userId: true,
  provider: true,
  providerRef: true,
  purpose: true,
  planKey: true,
  billingInterval: true,
  status: true,
  amountMinor: true,
  refundedMinor: true,
  currency: true,
  failureCode: true,
  createdAt: true,
  settledAt: true,
} as const satisfies Prisma.PaymentSelect;

type PaymentRow = Prisma.PaymentGetPayload<{ select: typeof PAYMENT_SELECT }>;

function toSubscriptionView(row: SubscriptionRow): AdminSubscriptionView {
  return {
    id: row.id,
    userId: row.userId,
    planKey: row.planVersion.plan.key,
    planVersion: row.planVersion.version,
    status: row.status,
    source: row.source,
    renewal: row.renewal,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt?.toISOString() ?? null,
    graceEndsAt: row.graceEndsAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPaymentView(row: PaymentRow): AdminPaymentView {
  return {
    id: row.id,
    userId: row.userId,
    provider: row.provider,
    providerRef: row.providerRef,
    purpose: row.purpose,
    planKey: row.planKey,
    billingInterval: row.billingInterval,
    status: row.status,
    amountMinor: Number(row.amountMinor),
    refundedMinor: Number(row.refundedMinor),
    currency: row.currency,
    failureCode: row.failureCode,
    createdAt: row.createdAt.toISOString(),
    settledAt: row.settledAt?.toISOString() ?? null,
  };
}

/**
 * Audit state of a subscription: plan, status, source and period end (ids only, no PII). Keys avoid
 * the redaction guard's secret words (`key`, `code`, …), so `plan` rather than `planKey`.
 */
function subscriptionAudit(row: SubscriptionRow | null): AdminAuditPayload {
  if (row === null) return { plan: DEFAULT_PLAN_KEY, status: null };
  return {
    assignmentId: row.id,
    plan: row.planVersion.plan.key,
    planVersion: row.planVersion.version,
    status: row.status,
    source: row.source,
    endsAt: row.endsAt?.toISOString() ?? null,
  };
}

const notFound = () => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such account.');

const planChangeRefused = (reason: string) =>
  new ApiException(
    HttpStatus.CONFLICT,
    'ADMIN_PLAN_CHANGE_REFUSED',
    'This plan change is not possible for the account now.',
    { reason },
  );

/**
 * Admin billing (backlog P10-08 part 1, ADR-0092). The controller has already checked the
 * permission and, for writes, a fresh step-up (catalogue). Reads are plain queries; every write
 * applies its change and its audit record (`before` / `after`, the admin's reason) in **one**
 * transaction.
 *
 * - **Plans / prices**: read-only. Prices of a published version are immutable (database trigger);
 *   a price change is a new plan version (ROADMAP decision #82) — there is no write route here.
 * - **Gateways**: on/off only. The view reads non-secret config (routes, modes) and says whether
 *   a provider is configured; credentials are never read, stored or returned. A switch only
 *   narrows: off refuses new checkouts, on never configures a provider.
 * - **Manual plan grant / revoke**: through the subscription lifecycle (`admin_grant` / `expire`,
 *   source `admin`) with an idempotent event key from the admin's `requestKey`; a replay changes
 *   nothing and writes no second audit record. Revoke is limited to admin-granted plans.
 */
@Injectable()
export class AdminBillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  // ── Plans ────────────────────────────────────────────────────────────────────────────────────

  async plans(): Promise<AdminPlanView[]> {
    const [plans, live] = await Promise.all([
      this.prisma.plan.findMany({
        orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
        include: {
          versions: {
            orderBy: { version: 'desc' },
            include: {
              entitlements: { orderBy: { key: 'asc' } },
              prices: { orderBy: [{ currency: 'asc' }, { interval: 'asc' }] },
            },
          },
        },
      }),
      this.prisma.userPlanAssignment.groupBy({
        by: ['planVersionId'],
        where: { status: { in: [...LIVE_PLAN_ASSIGNMENT_STATUSES] } },
        _count: { _all: true },
      }),
    ]);
    const liveBy = new Map(live.map((g) => [g.planVersionId, g._count._all]));
    return plans.map((plan) => {
      const names = (plan.names ?? {}) as { en?: string; fa?: string };
      return {
        key: plan.key,
        names: { en: names.en ?? plan.key, fa: names.fa ?? plan.key },
        active: plan.active,
        versions: plan.versions.map((v) => ({
          id: v.id,
          version: v.version,
          status: v.status,
          publishedAt: v.publishedAt?.toISOString() ?? null,
          retiredAt: v.retiredAt?.toISOString() ?? null,
          entitlements: v.entitlements.map((e) => ({
            key: e.key,
            kind: e.kind,
            enabled: e.kind === 'boolean' ? (e.boolValue ?? false) : null,
            limit: e.kind === 'limit' && e.limitValue !== null ? Number(e.limitValue) : null,
          })),
          prices: v.prices.map((p) => ({
            currency: p.currency,
            amountMinor: Number(p.amountMinor),
            interval: p.interval,
            active: p.active,
            placeholder: p.placeholder,
          })),
          liveSubscriptions: liveBy.get(v.id) ?? 0,
        })),
      };
    });
  }

  // ── Subscriptions and payments ──────────────────────────────────────────────────────────────

  async subscriptions(
    actor: BillingActor,
    query: AdminSubscriptionsQuery,
  ): Promise<AdminPage<AdminSubscriptionView>> {
    const rows = await this.prisma.userPlanAssignment.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.userId ? { userId: query.userId } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: SUBSCRIPTION_SELECT,
    });
    const result = page(rows, query.limit, toSubscriptionView);
    await this.recordRead(
      actor,
      {
        view: 'subscriptions',
        filter: query.status ?? null,
        count: result.items.length,
        page: query.cursor ? 'next' : 'first',
      },
      query.userId ? { type: 'user', id: query.userId } : null,
    );
    return result;
  }

  async payments(
    actor: BillingActor,
    query: AdminPaymentsQuery,
  ): Promise<AdminPage<AdminPaymentView>> {
    const rows = await this.prisma.payment.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.provider ? { provider: query.provider } : {}),
        ...(query.userId ? { userId: query.userId } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: PAYMENT_SELECT,
    });
    const result = page(rows, query.limit, toPaymentView);
    await this.recordRead(
      actor,
      {
        view: 'payments',
        filter: query.status ?? null,
        provider: query.provider ?? null,
        count: result.items.length,
        page: query.cursor ? 'next' : 'first',
      },
      query.userId ? { type: 'user', id: query.userId } : null,
    );
    return result;
  }

  /**
   * The read audit of a list of customer billing records (P10-08 part 2, ADR-0095: audited like
   * P10-07's user reads, ADR-0094) — the view, filters and result count, the account when the list
   * was filtered to one. Written before the answer leaves; a failed write fails the read.
   */
  async recordRead(
    actor: BillingActor,
    details: AdminAuditPayload,
    target: { type: string; id: string } | null = null,
  ): Promise<void> {
    await this.auditLog.record({
      action: 'admin.billing.records_viewed',
      outcome: 'success',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target,
      details: { ...details, actorRole: actor.role },
    });
  }

  // ── Gateways ────────────────────────────────────────────────────────────────────────────────

  async gateways(): Promise<AdminGatewayView[]> {
    const rows = await this.prisma.paymentGatewaySwitch.findMany();
    return gatewayViews(
      this.registry.config,
      new Map(rows.map((r) => [r.provider, { enabled: r.enabled, updatedAt: r.updatedAt }])),
    );
  }

  async setGateway(
    actor: BillingActor,
    provider: AdminSwitchableProvider,
    enabled: boolean,
  ): Promise<AdminGatewayView> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${GATEWAY_SWITCH_LOCK_NAME}, 0))`;
      const existing = await tx.paymentGatewaySwitch.findUnique({ where: { provider } });
      const before = existing?.enabled ?? true;
      await tx.paymentGatewaySwitch.upsert({
        where: { provider },
        create: { provider, enabled },
        update: { enabled },
      });
      await this.audit(tx, 'admin.billing.gateway_changed', actor, {
        target: { type: 'payment_gateway', id: provider },
        details: { changed: before !== enabled },
        before: { enabled: before, stored: existing !== null },
        after: { enabled, stored: true },
      });
    });
    const view = (await this.gateways()).find((g) => g.provider === provider);
    if (!view) {
      // The fake is listed only where configured; its switch is still stored.
      return {
        provider,
        configured: false,
        mode: null,
        currencies: [],
        enabled,
        open: false,
        updatedAt: new Date().toISOString(),
      };
    }
    return view;
  }

  // ── One account ─────────────────────────────────────────────────────────────────────────────

  /**
   * Exact lookup by id or e-mail (no fuzzy search; the same exact match as the user directory,
   * `exactUserQuery`); a deleted account is not found. The read is audited `admin.users.viewed`
   * (`via: billing`) before the answer (P10-07, ADR-0094; resolves decision #82 (4)).
   */
  async lookup(
    actor: BillingActor,
    query: AdminBillingUserLookup,
  ): Promise<AdminBillingAccountView> {
    const exact = exactUserQuery(query.userId ?? query.email!);
    const user = await this.prisma.user.findFirst({
      where: exact.kind === 'id' ? { id: exact.id } : { email: exact.email },
      select: { id: true, deletedAt: true },
    });
    if (!user || user.deletedAt !== null) throw notFound();
    const view = await this.account(user.id);
    await this.auditLog.record({
      action: 'admin.users.viewed',
      outcome: 'success',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target: { type: 'user', id: user.id },
      details: { via: 'billing', actorRole: actor.role },
    });
    return view;
  }

  async account(
    userId: string,
    db: Tx | PrismaService = this.prisma,
  ): Promise<AdminBillingAccountView> {
    const now = new Date();
    const [current, providerLive, subscriptions, events, payments] = await Promise.all([
      this.currentSubscription(db, userId, now),
      this.providerSubscriptionLive(db, userId),
      db.userPlanAssignment.findMany({
        where: { userId },
        orderBy: { id: 'desc' },
        take: ACCOUNT_HISTORY,
        select: SUBSCRIPTION_SELECT,
      }),
      db.subscriptionEvent.findMany({
        where: { userId },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: ACCOUNT_HISTORY,
        select: { event: true, fromStatus: true, toStatus: true, source: true, occurredAt: true },
      }),
      db.payment.findMany({
        where: { userId },
        orderBy: { id: 'desc' },
        take: ACCOUNT_HISTORY,
        select: PAYMENT_SELECT,
      }),
    ]);
    return {
      userId,
      current: current ? toSubscriptionView(current) : null,
      providerSubscriptionLive: providerLive,
      subscriptions: subscriptions.map(toSubscriptionView),
      events: events.map((e) => ({
        event: e.event,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        source: e.source,
        occurredAt: e.occurredAt.toISOString(),
      })),
      payments: payments.map(toPaymentView),
    };
  }

  async grant(
    actor: BillingActor,
    userId: string,
    input: AdminPlanGrantInput,
  ): Promise<AdminBillingAccountView> {
    await this.assertUser(userId);
    const plan = await this.prisma.planVersion.findFirst({
      where: { status: 'published', plan: { key: input.planKey } },
      select: { id: true },
    });
    if (!plan || input.planKey === DEFAULT_PLAN_KEY) {
      await this.refused('admin.billing.plan_granted', actor, userId, 'plan_not_grantable', input);
      throw new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PLAN_NOT_GRANTABLE',
        'This plan cannot be granted.',
      );
    }
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        const before = await this.currentSubscription(tx, userId, now);
        const result = await this.lifecycle.applyIn(tx, {
          userId,
          event: 'admin_grant',
          planKey: input.planKey,
          periodEnd: grantPeriodEnd(now, input.days),
          source: 'admin',
          eventKey: eventKeyOf(input.requestKey),
          now,
        });
        if (result.replayed) return; // the same request again: nothing changed, nothing to audit
        const after = await this.currentSubscription(tx, userId, now);
        await this.audit(tx, 'admin.billing.plan_granted', actor, {
          target: { type: 'user', id: userId },
          details: {
            reason: input.reason,
            plan: input.planKey,
            days: input.days,
            attemptId: input.requestKey,
          },
          before: subscriptionAudit(before),
          after: subscriptionAudit(after),
        });
      });
    } catch (error) {
      if (error instanceof SubscriptionTransitionError) {
        await this.refused('admin.billing.plan_granted', actor, userId, error.reason, input);
        throw planChangeRefused(error.reason);
      }
      throw error;
    }
    return this.account(userId);
  }

  async revoke(
    actor: BillingActor,
    userId: string,
    input: AdminPlanRevokeInput,
  ): Promise<AdminBillingAccountView> {
    await this.assertUser(userId);
    const now = new Date();
    const eventKey = eventKeyOf(input.requestKey);
    const state: { refusal: string | null } = { refusal: null };
    try {
      await this.prisma.$transaction(async (tx) => {
        const seen = await tx.subscriptionEvent.findUnique({
          where: { userId_eventKey: { userId, eventKey } },
          select: { event: true },
        });
        if (seen) {
          if (seen.event !== 'expire') state.refusal = 'event_key_reused';
          return; // a replay of this request: nothing changed, nothing to audit
        }
        const before = await this.currentSubscription(tx, userId, now);
        state.refusal = revokeRefusal(before, await this.providerSubscriptionLive(tx, userId));
        if (state.refusal !== null || before === null) return;
        const result = await this.lifecycle.applyIn(tx, {
          userId,
          event: 'expire',
          assignmentId: before.id,
          expectStatus: before.status as PlanAssignmentStatus,
          source: 'admin',
          eventKey,
          now,
        });
        if (result.skipped) {
          state.refusal = 'changed_concurrently';
          return;
        }
        if (result.replayed) return;
        const after = await tx.userPlanAssignment.findUniqueOrThrow({
          where: { id: before.id },
          select: SUBSCRIPTION_SELECT,
        });
        await this.audit(tx, 'admin.billing.plan_revoked', actor, {
          target: { type: 'user', id: userId },
          details: { reason: input.reason, attemptId: input.requestKey },
          before: subscriptionAudit(before),
          after: subscriptionAudit(after),
        });
      });
    } catch (error) {
      if (error instanceof SubscriptionTransitionError) state.refusal = error.reason;
      else throw error;
    }
    if (state.refusal !== null) {
      await this.refused('admin.billing.plan_revoked', actor, userId, state.refusal, input);
      throw planChangeRefused(state.refusal);
    }
    return this.account(userId);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  private async assertUser(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { deletedAt: true },
    });
    if (!user || user.deletedAt !== null) throw notFound();
  }

  /** The live subscription, else the canceled one still in force (as the lifecycle picks it). */
  private async currentSubscription(
    db: Tx | PrismaService,
    userId: string,
    now: Date,
  ): Promise<SubscriptionRow | null> {
    const rows = await db.userPlanAssignment.findMany({
      where: {
        userId,
        OR: [
          { status: { in: [...LIVE_PLAN_ASSIGNMENT_STATUSES] } },
          { status: 'canceled', endsAt: { gt: now } },
        ],
      },
      orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
      select: SUBSCRIPTION_SELECT,
    });
    return rows.find((r) => r.status !== 'canceled') ?? rows[0] ?? null;
  }

  private async providerSubscriptionLive(db: Tx | PrismaService, userId: string): Promise<boolean> {
    const live = await db.paymentSubscription.findFirst({
      where: { userId, status: { in: ['active', 'cancel_scheduled'] } },
      select: { id: true },
    });
    return live !== null;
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
    action: 'admin.billing.plan_granted' | 'admin.billing.plan_revoked',
    actor: BillingActor,
    userId: string,
    refusal: string,
    input: { reason: string; requestKey: string; planKey?: string },
  ): Promise<void> {
    return this.auditLog.recordBestEffort({
      action,
      outcome: 'refused',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target: { type: 'user', id: userId },
      details: {
        refusal,
        reason: input.reason,
        attemptId: input.requestKey,
        ...(input.planKey ? { plan: input.planKey } : {}),
        actorRole: actor.role,
      },
    });
  }
}

/** The lifecycle event key of an admin request (unique per user: a retry is a replay). */
function eventKeyOf(requestKey: string): string {
  return `admin:${requestKey}`;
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
