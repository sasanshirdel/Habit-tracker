import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';

/**
 * The billing section (`billing`) of the user's data export (P9-01, ADR-0074, ADR-0025): every
 * plan assignment of the user with the plan key and version it pointed at, and (P9-03, ADR-0076)
 * the subscription lifecycle history (the internal idempotency key is not exported), and (P9-07,
 * ADR-0078) the user's payments, and (P9-06, ADR-0080) the user's provider subscriptions, and
 * (P9-09, ADR-0081) the user's coupon redemptions (not the coupons table, nor the idempotency key),
 * and (P9-10, ADR-0101) the refunds of the user's payments (not the idempotency key). The
 * plan catalog is
 * system data and not exported. Account deletion needs nothing here: the table cascades from
 * `users`.
 */
@Injectable()
export class BillingDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'billing';
  readonly tables = {
    user_plan_assignments: 'included',
    subscription_events: 'included',
    // P9-07 (ADR-0078): the user's payments (no idempotency key, no card data — there is none).
    payments: 'included',
    // P9-06 (ADR-0080): provider subscriptions (Stripe sub_/cus_ ids, status, period end).
    payment_subscriptions: 'included',
    payment_ref_aliases: {
      excluded:
        'Lookup index of other provider ids (invoice, payment intent) of payments already exported in payments',
    },
    // P9-09 (ADR-0081): the user's own coupon redemptions (the coupons table is system data).
    coupon_redemptions: 'included',
    // P9-10 (ADR-0101): refunds of the user's payments (no idempotency key, no requester id).
    payment_refunds: 'included',
    payment_webhook_events: {
      excluded:
        'Processing ledger of provider webhooks (ids, kinds, statuses, a body hash): the outcome is exported in payments and subscriptionEvents; purged after 90 days',
    },
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.userPlanAssignment.findMany({
      where: { userId },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      include: { planVersion: { include: { plan: { select: { key: true } } } } },
    });
    const events = await db.subscriptionEvent.findMany({
      where: { userId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
    const payments = await db.payment.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const subscriptions = await db.paymentSubscription.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const redemptions = await db.couponRedemption.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { coupon: { select: { code: true } } },
    });
    const refunds = await db.paymentRefund.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return {
      planAssignments: rows.map((r) => ({
        id: r.id,
        plan: r.planVersion.plan.key,
        planVersion: r.planVersion.version,
        status: r.status,
        source: r.source,
        renewal: r.renewal,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt?.toISOString() ?? null,
        graceEndsAt: r.graceEndsAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
      subscriptionEvents: events.map((e) => ({
        id: e.id,
        assignmentId: e.assignmentId,
        event: e.event,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        source: e.source,
        periodEndsAt: e.periodEndsAt?.toISOString() ?? null,
        graceEndsAt: e.graceEndsAt?.toISOString() ?? null,
        occurredAt: e.occurredAt.toISOString(),
      })),
      payments: payments.map((p) => ({
        id: p.id,
        provider: p.provider,
        providerRef: p.providerRef,
        purpose: p.purpose,
        plan: p.planKey,
        amountMinor: Number(p.amountMinor),
        refundedMinor: Number(p.refundedMinor),
        currency: p.currency,
        status: p.status,
        failureCode: p.failureCode,
        periodEndsAt: p.periodEndsAt?.toISOString() ?? null,
        settledAt: p.settledAt?.toISOString() ?? null,
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
      })),
      paymentSubscriptions: subscriptions.map((s) => ({
        id: s.id,
        provider: s.provider,
        subscriptionRef: s.subscriptionRef,
        customerRef: s.customerRef,
        initialPaymentId: s.initialPaymentId,
        plan: s.planKey,
        amountMinor: Number(s.amountMinor),
        currency: s.currency,
        status: s.status,
        currentPeriodEnd: s.currentPeriodEndsAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
        updatedAt: s.updatedAt.toISOString(),
      })),
      couponRedemptions: redemptions.map((r) => ({
        id: r.id,
        code: r.coupon.code,
        status: r.status,
        plan: r.planKey,
        interval: r.interval,
        currency: r.currency,
        priceMinor: Number(r.priceMinor),
        discountMinor: Number(r.discountMinor),
        amountMinor: Number(r.amountMinor),
        paymentId: r.paymentId,
        reservedAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt.toISOString(),
        redeemedAt: r.redeemedAt?.toISOString() ?? null,
        releasedAt: r.releasedAt?.toISOString() ?? null,
        releaseReason: r.releaseReason,
      })),
      paymentRefunds: refunds.map((r) => ({
        id: r.id,
        paymentId: r.paymentId,
        provider: r.provider,
        providerRefundRef: r.providerRefundRef,
        amountMinor: Number(r.amountMinor),
        currency: r.currency,
        status: r.status,
        reason: r.reason,
        origin: r.origin,
        failureCode: r.failureCode,
        createdAt: r.createdAt.toISOString(),
        settledAt: r.settledAt?.toISOString() ?? null,
      })),
    };
  }
}
