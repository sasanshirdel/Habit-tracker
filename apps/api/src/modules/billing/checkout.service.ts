import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isPaymentError, money, type PaymentGateway, type PaymentRegistry } from '@habit/payments';
import {
  LIVE_PLAN_ASSIGNMENT_STATUSES,
  PLAN_CURRENCIES,
  type BillingPaymentList,
  type BillingPaymentPurpose,
  type BillingPaymentStatus,
  type BillingPaymentView,
  type BillingPortalSession,
  type CheckoutOptions,
  type CheckoutStarted,
  type PlanAssignmentStatus,
  type PlanCurrency,
  type PlanRenewalMode,
} from '@habit/shared-types';
import type { CheckoutStartRequest } from '@habit/shared-validation';
import { ApiException } from '../../common/errors/api-exception.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import { decideCheckout, type CheckoutSubject } from './checkout-policy.js';
import {
  attachCouponPaymentIn,
  offeredPriceIn,
  releaseCouponReservationIn,
  reserveCouponIn,
} from './coupon.service.js';
import { gatewayOpen, gatewaySwitchesIn } from './payment-gateway-switches.js';
import { PAYMENT_REGISTRY } from './payments.providers.js';
import { SubscriptionTransitionError } from './subscription-lifecycle.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Checkout and the customer billing portal (backlog P9-08, ADR-0082).
 *
 * `start` — one checkout attempt:
 * 1. refuse while another checkout of the user is open (a `pending` payment younger than
 *    {@link CHECKOUT_POLICY.openCheckoutMs}), or when the key was already used;
 * 2. read the current subscription and ask `decideCheckout` (pure) what may be bought;
 * 3. price it on the server: the offered price, or a coupon **reserved** under the payment's
 *    idempotency key (ADR-0081) — the client never sends an amount;
 * 4. call the provider (`createSubscription` for an auto-renewing provider, month / year, no
 *    coupon; else a one-off `createCheckout`); on failure release the coupon, charge nothing;
 * 5. write the `payments` row (`pending`, its idempotency key, the paid-through date it buys)
 *    and link the coupon reservation in one transaction.
 *
 * The outcome is never taken from the browser: the return callback, the signed webhook and the
 * hourly reconciliation settle the row (ADR-0078/0079/0080), which applies the lifecycle event.
 */
export const CHECKOUT_POLICY = {
  /** A pending payment younger than this blocks a second checkout (no double charge). */
  openCheckoutMs: 20 * 60_000,
  /** Billing history page size (newest first). */
  historyLimit: 50,
} as const;

interface PaymentRow {
  id: string;
  provider: string;
  purpose: string;
  planKey: string | null;
  status: string;
  amountMinor: bigint;
  refundedMinor: bigint;
  currency: string;
  periodEndsAt: Date | null;
  createdAt: Date;
  settledAt: Date | null;
  couponRedemption: { discountMinor: bigint; coupon: { code: string } } | null;
}

const PAYMENT_SELECT = {
  id: true,
  provider: true,
  purpose: true,
  planKey: true,
  status: true,
  amountMinor: true,
  refundedMinor: true,
  currency: true,
  periodEndsAt: true,
  createdAt: true,
  settledAt: true,
  couponRedemption: { select: { discountMinor: true, coupon: { select: { code: true } } } },
} as const;

export function toPaymentView(row: PaymentRow): BillingPaymentView {
  return {
    id: row.id,
    provider: row.provider,
    purpose: row.purpose as BillingPaymentPurpose,
    planKey: row.planKey,
    status: row.status as BillingPaymentStatus,
    amountMinor: Number(row.amountMinor),
    refundedMinor: Number(row.refundedMinor),
    currency: row.currency as PlanCurrency,
    discountMinor: row.couponRedemption ? Number(row.couponRedemption.discountMinor) : 0,
    couponCode: row.couponRedemption?.coupon.code ?? null,
    periodEndsAt: row.periodEndsAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    settledAt: row.settledAt?.toISOString() ?? null,
  };
}

const checkoutRefused = (reason: string) =>
  new ApiException(HttpStatus.CONFLICT, 'CHECKOUT_NOT_ALLOWED', 'This plan cannot be bought now.', {
    reason,
  });

const unavailable = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'PAYMENT_UNAVAILABLE',
    'Payments are not available for this currency right now.',
  );

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger('Checkout');
  private readonly apiPublicUrl: string;
  private readonly webAppUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
    config: ConfigService<Env, true>,
  ) {
    this.apiPublicUrl = config.get('API_PUBLIC_URL', { infer: true });
    this.webAppUrl = config.get('WEB_APP_URL', { infer: true });
  }

  /**
   * The gateway that may start a checkout in `currency`, or null: configured by the environment
   * and not switched off by an admin (P10-08, ADR-0092 — the switch only narrows).
   */
  private async gatewayFor(currency: PlanCurrency): Promise<PaymentGateway | null> {
    const gateway = this.registry.forCurrency(currency);
    if (!gateway.enabled) return null;
    return gatewayOpen(gateway, await gatewaySwitchesIn(this.prisma)) ? gateway : null;
  }

  async options(): Promise<CheckoutOptions> {
    const switches = await gatewaySwitchesIn(this.prisma);
    const open = PLAN_CURRENCIES.map((c) => [c, this.registry.forCurrency(c)] as const).filter(
      ([, gateway]) => gatewayOpen(gateway, switches),
    );
    return {
      currencies: open.map(([c]) => c),
      autoRenewal: open.filter(([, g]) => g.supports('recurring')).map(([c]) => c),
    };
  }

  /** The user's live subscription, else their canceled one still in force; null otherwise. */
  private async currentSubject(userId: string, now: Date): Promise<CheckoutSubject | null> {
    const row = await this.prisma.userPlanAssignment.findFirst({
      where: {
        userId,
        OR: [
          { status: { in: [...LIVE_PLAN_ASSIGNMENT_STATUSES] } },
          { status: 'canceled', endsAt: { gt: now } },
        ],
      },
      orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
      select: {
        status: true,
        endsAt: true,
        planVersion: { select: { plan: { select: { key: true } } } },
      },
    });
    if (!row) return null;
    return {
      status: row.status as PlanAssignmentStatus,
      planKey: row.planVersion.plan.key,
      endsAt: row.endsAt,
    };
  }

  private liveProviderSubscription(userId: string) {
    return this.prisma.paymentSubscription.findFirst({
      where: { userId, status: { in: ['active', 'cancel_scheduled'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, provider: true, subscriptionRef: true, customerRef: true, status: true },
    });
  }

  async start(
    userId: string,
    body: CheckoutStartRequest,
    now: Date = new Date(),
  ): Promise<CheckoutStarted> {
    const gateway = await this.gatewayFor(body.currency);
    if (!gateway) throw unavailable();
    const idempotencyKey = `checkout:${userId}:${body.checkoutKey}`;

    const [used, open, current, providerSub, lastPaid] = await Promise.all([
      this.prisma.payment.findUnique({ where: { idempotencyKey }, select: { id: true } }),
      this.prisma.payment.findFirst({
        where: {
          userId,
          status: 'pending',
          createdAt: { gt: new Date(now.getTime() - CHECKOUT_POLICY.openCheckoutMs) },
        },
        select: { id: true },
      }),
      this.currentSubject(userId, now),
      this.liveProviderSubscription(userId),
      this.prisma.payment.findFirst({
        where: { userId, status: { in: ['succeeded', 'partially_refunded'] } },
        orderBy: { createdAt: 'desc' },
        select: { currency: true },
      }),
    ]);
    if (used) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_REUSED',
        'This checkout was already started; start a new one.',
      );
    }
    if (open) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'CHECKOUT_IN_PROGRESS',
        'Another payment is still in progress. Finish it, or try again in a few minutes.',
        { paymentId: open.id },
      );
    }

    const decision = decideCheckout({
      current,
      providerSubscription: providerSub !== null,
      lastPaidCurrency: (lastPaid?.currency as PlanCurrency | undefined) ?? null,
      target: { planKey: body.planKey, interval: body.interval, currency: body.currency },
      now,
    });
    if (!decision.ok) throw checkoutRefused(decision.reason);

    const target = { planKey: body.planKey, interval: body.interval, currency: body.currency };
    const coupon = body.couponCode;
    let amountMinor: bigint;
    if (coupon !== undefined) {
      const reservation = await this.prisma.$transaction(
        (tx) => reserveCouponIn(tx, { userId, code: coupon, ...target, idempotencyKey, now }),
        { maxWait: 10_000, timeout: 15_000 },
      );
      amountMinor = reservation.amountMinor;
    } else {
      const offered = await offeredPriceIn(this.prisma, target);
      if (offered === null) {
        throw new ApiException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'PRICE_NOT_OFFERED',
          'This plan price is not on sale.',
        );
      }
      amountMinor = offered;
    }

    const renewal: PlanRenewalMode =
      decision.purpose === 'initial' &&
      body.interval !== 'lifetime' &&
      coupon === undefined &&
      gateway.supports('recurring')
        ? 'auto'
        : 'manual';
    const paymentId = randomUUID();
    const amount = money(Number(amountMinor), body.currency);
    const returnUrl = `${this.apiPublicUrl}/api/v1/billing/callback/${gateway.id}`;
    const reference = `pay_${paymentId.replaceAll('-', '')}`;

    let providerRef: string;
    let redirectUrl: string;
    let expiresAt: string | null = null;
    try {
      if (renewal === 'auto') {
        const sub = await gateway.createSubscription({
          idempotencyKey,
          amount,
          interval: body.interval === 'year' ? 'year' : 'month',
          reference,
          returnUrl,
        });
        if (sub.redirectUrl === null) throw new Error('subscription without a checkout page');
        providerRef = sub.providerRef;
        redirectUrl = sub.redirectUrl;
      } else {
        const session = await gateway.createCheckout({
          idempotencyKey,
          amount,
          purpose: decision.purpose,
          reference,
          returnUrl,
          description: `${body.planKey} (${body.interval})`,
        });
        providerRef = session.providerRef;
        redirectUrl = session.redirectUrl;
        expiresAt = session.expiresAt;
      }
    } catch (error) {
      if (coupon !== undefined) {
        await this.prisma
          .$transaction((tx) => releaseCouponReservationIn(tx, idempotencyKey, now))
          .catch(() => undefined);
      }
      const code = isPaymentError(error) ? error.code : 'unexpected';
      this.logger.warn({ msg: 'checkout provider call failed', provider: gateway.id, code });
      if (isPaymentError(error) && error.code === 'PAYMENT_PROVIDER_UNAVAILABLE')
        throw unavailable();
      throw new ApiException(
        HttpStatus.BAD_GATEWAY,
        'PAYMENT_PROVIDER_ERROR',
        'The payment provider could not start the payment. Nothing was charged.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          id: paymentId,
          userId,
          provider: gateway.id,
          providerRef,
          purpose: decision.purpose,
          planKey: body.planKey,
          amountMinor,
          currency: body.currency,
          // The price interval bought (P10-06): MRR / ARR normalise by it.
          billingInterval: body.interval,
          idempotencyKey,
          periodEndsAt: decision.periodEnd,
          createdAt: now,
        },
      });
      if (coupon !== undefined) {
        const linked = await attachCouponPaymentIn(tx, { idempotencyKey, paymentId, userId });
        // The reservation expired between pricing and here: still honoured (ADR-0081 §5).
        if (!linked) this.logger.warn({ msg: 'coupon reservation not linked', paymentId });
      }
    });
    this.logger.log({
      msg: 'checkout started',
      paymentId,
      provider: gateway.id,
      purpose: decision.purpose,
      renewal,
    });
    return {
      paymentId,
      provider: gateway.id,
      redirectUrl,
      purpose: decision.purpose,
      renewal,
      amountMinor: Number(amountMinor),
      currency: body.currency,
      expiresAt,
    };
  }

  async payments(userId: string): Promise<BillingPaymentList> {
    const rows = await this.prisma.payment.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CHECKOUT_POLICY.historyLimit,
      select: PAYMENT_SELECT,
    });
    return { payments: rows.map(toPaymentView) };
  }

  async payment(userId: string, id: string): Promise<BillingPaymentView> {
    const row = await this.prisma.payment.findFirst({
      where: { id, userId },
      select: PAYMENT_SELECT,
    });
    if (!row) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Payment not found.');
    return toPaymentView(row);
  }

  /**
   * Cancel at period end. A provider subscription (Stripe) is canceled at the provider first
   * (`cancel_at_period_end`), then our lifecycle `cancel` is applied; the provider's later
   * `subscription.canceled` webhook is then a tolerated no-op (ADR-0080).
   */
  async cancel(userId: string, now: Date = new Date()): Promise<void> {
    const sub = await this.liveProviderSubscription(userId);
    if (sub && sub.status === 'active') {
      const gateway = this.registry.byProvider(sub.provider);
      if (!gateway?.enabled || !gateway.supports('recurring')) throw unavailable();
      try {
        await gateway.cancelSubscription({
          idempotencyKey: `cancel:${sub.id}`,
          providerRef: sub.subscriptionRef,
        });
      } catch (error) {
        this.logger.warn({
          msg: 'provider cancel failed',
          provider: sub.provider,
          code: isPaymentError(error) ? error.code : 'unexpected',
        });
        throw new ApiException(
          HttpStatus.BAD_GATEWAY,
          'PAYMENT_PROVIDER_ERROR',
          'The payment provider could not cancel the subscription. Nothing changed.',
        );
      }
    }
    await this.applyUserEvent(userId, 'cancel', now);
  }

  /** Undo a cancel before the period ends (manual renewal only; a provider subscription uses the portal). */
  async resume(userId: string, now: Date = new Date()): Promise<void> {
    const sub = await this.liveProviderSubscription(userId);
    if (sub) throw checkoutRefused('provider_subscription');
    await this.applyUserEvent(userId, 'resume', now);
  }

  private async applyUserEvent(userId: string, event: 'cancel' | 'resume', now: Date) {
    try {
      await this.lifecycle.apply({ userId, event, source: 'system', now });
    } catch (error) {
      if (error instanceof SubscriptionTransitionError) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          event === 'cancel'
            ? 'There is no subscription to cancel.'
            : 'There is no canceled subscription to resume.',
        );
      }
      throw error;
    }
  }

  async portal(userId: string, now: Date = new Date()): Promise<BillingPortalSession> {
    const sub = await this.liveProviderSubscription(userId);
    const gateway = sub ? this.registry.byProvider(sub.provider) : undefined;
    if (!sub || sub.customerRef === null || !gateway?.enabled) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'There is no provider billing portal for your subscription.',
      );
    }
    if (!gateway.supports('customer_portal')) throw unavailable();
    try {
      const session = await gateway.createPortalSession({
        idempotencyKey: `portal:${sub.id}:${now.getTime()}`,
        customerRef: sub.customerRef,
        returnUrl: `${this.webAppUrl}/settings/billing`,
      });
      return { url: session.url };
    } catch (error) {
      this.logger.warn({
        msg: 'portal session failed',
        provider: sub.provider,
        code: isPaymentError(error) ? error.code : 'unexpected',
      });
      throw new ApiException(
        HttpStatus.BAD_GATEWAY,
        'PAYMENT_PROVIDER_ERROR',
        'The payment provider could not open the billing portal.',
      );
    }
  }
}
