import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  isPaymentError,
  money,
  type PaymentGateway,
  type PaymentRegistry,
  type PaymentResult,
} from '@habit/payments';
import { PrismaService } from '../../database/index.js';
import { isForward } from './payment-webhooks.service.js';
import { applySettlementIn, lockPaymentIn, sameAmount } from './payment-settlement.js';
import { stopChecksForMismatchIn } from './payments-reconcile.js';
import { PAYMENT_REGISTRY } from './payments.providers.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Provider return callback (backlog P9-05, ADR-0079 §3) — where a redirect gateway sends the
 * browser back after its hosted page: **Zarinpal**
 * (`GET /billing/callback/zarinpal?Authority=…&Status=OK|NOK`) and, since P9-06 (ADR-0080),
 * **Stripe** Checkout (`GET /billing/callback/stripe?session_id=cs_…`, server-side session
 * retrieve).
 *
 * The query is **never trusted**: `Status` is ignored and `Authority` only identifies our
 * `payments` row. The outcome always comes from a fresh server-side `verifyReturn` (Zarinpal
 * PaymentVerification with **our recorded amount**), then, in **one transaction**, the row is
 * locked `FOR UPDATE`, its status moves forward only, and the lifecycle event from
 * `lifecycleInputForPayment` is applied (`pay:zarinpal:<authority>:verify.succeeded`, the same
 * key the hourly reconciliation would use) — so a reload, a double callback, or the callback
 * racing the reconciliation grants exactly once.
 *
 * - An amount mismatch is dead-lettered (`failure_code = amount_mismatch`, no more checks) and
 *   never granted.
 * - A provider failure (timeout, outage) changes nothing: the payment stays `pending` and the
 *   reconciliation re-verifies it (ADR-0078 §5).
 * - Logs carry the payment id, provider and codes only — never the authority, amounts or query.
 */
export type PaymentReturnOutcome = 'succeeded' | 'pending' | 'failed';

/**
 * The query parameter that carries the provider reference, and its shape, per redirect provider:
 * Zarinpal's `Authority`; Stripe's `session_id` (P9-06, ADR-0080: our `success_url` carries
 * Stripe's `{CHECKOUT_SESSION_ID}` template).
 */
const RETURN_REF: Readonly<Record<string, { readonly param: string; readonly pattern: RegExp }>> =
  Object.freeze({
    zarinpal: { param: 'Authority', pattern: /^[A-Za-z0-9]{8,64}$/ },
    stripe: { param: 'session_id', pattern: /^cs_(?:test|live)_[A-Za-z0-9]{1,250}$/ },
  });

export function outcomeOf(status: string): PaymentReturnOutcome {
  if (status === 'succeeded' || status === 'partially_refunded') return 'succeeded';
  if (status === 'pending') return 'pending';
  return 'failed';
}

@Injectable()
export class PaymentCallbackService {
  private readonly logger = new Logger('PaymentCallback');

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  /**
   * The gateway for a callback route's `:provider`, or `null` (→ 404): a provider with a return
   * parameter we know, configured (default or a currency route), enabled and `redirect_verify`.
   * With `PAYMENTS_PROVIDER=none` (production today) this is always `null`.
   */
  returnGateway(provider: string): PaymentGateway | null {
    if (!Object.hasOwn(RETURN_REF, provider)) return null;
    const configured =
      provider === this.registry.config.provider ||
      Object.values(this.registry.config.routes).includes(provider as never);
    if (!configured) return null;
    const gateway = this.registry.byProvider(provider);
    if (!gateway?.enabled || !gateway.supports('redirect_verify')) return null;
    return gateway;
  }

  /** The provider reference from the return query, or `null` when absent or malformed. */
  refFrom(provider: string, query: Readonly<Record<string, unknown>>): string | null {
    const spec = Object.hasOwn(RETURN_REF, provider) ? RETURN_REF[provider] : undefined;
    const value = spec === undefined ? undefined : query[spec.param];
    return spec !== undefined && typeof value === 'string' && spec.pattern.test(value)
      ? value
      : null;
  }

  async handleReturn(
    provider: string,
    providerRef: string,
    now: Date = new Date(),
  ): Promise<PaymentReturnOutcome> {
    const gateway = this.returnGateway(provider);
    if (!gateway) return 'failed';
    const row = await this.prisma.payment.findUnique({
      where: { provider_providerRef: { provider, providerRef } },
      select: { id: true, status: true, amountMinor: true, currency: true, failureCode: true },
    });
    if (!row) {
      this.logger.log({ msg: 'payment return for an unknown reference', provider });
      return 'failed';
    }
    // Already settled as paid: nothing to ask (a reload of the return page).
    if (outcomeOf(row.status) === 'succeeded' || row.status === 'refunded') {
      return outcomeOf(row.status);
    }
    if (row.failureCode === 'amount_mismatch') return 'failed';

    let remote: PaymentResult;
    try {
      remote = await gateway.verifyReturn({
        idempotencyKey: `return:${row.id}:${now.getTime()}`,
        providerRef,
        expectedAmount: money(Number(row.amountMinor), row.currency),
        returnParams: { [RETURN_REF[provider]!.param]: providerRef },
      });
    } catch (error) {
      if (isPaymentError(error) && error.details?.reason === 'amount_mismatch') {
        await this.prisma.$transaction(async (tx) => {
          const locked = await lockPaymentIn(tx, row.id);
          if (locked && locked.status === 'pending') await stopChecksForMismatchIn(tx, row.id);
        });
        this.logger.warn({ msg: 'payment amount mismatch', paymentId: row.id, provider });
        return 'failed';
      }
      // Outage, timeout, unknown at the provider: nothing changes; the reconciliation retries.
      this.logger.warn({
        msg: 'payment return verify failed',
        paymentId: row.id,
        provider,
        code: isPaymentError(error) ? error.code : 'unexpected',
      });
      return outcomeOf(row.status);
    }

    return this.prisma.$transaction(async (tx) => {
      const locked = await lockPaymentIn(tx, row.id);
      if (!locked) return 'failed';
      if (locked.failure_code === 'amount_mismatch') return 'failed';
      if (!sameAmount(locked, remote)) {
        await stopChecksForMismatchIn(tx, row.id);
        this.logger.warn({ msg: 'payment amount mismatch', paymentId: row.id, provider });
        return 'failed';
      }
      const current = locked.status as PaymentResult['status'];
      if (!isForward(current, remote.status)) {
        // Same or stale news (a concurrent return or the reconciliation got there first).
        return outcomeOf(current);
      }
      await applySettlementIn(tx, this.lifecycle, locked, remote, now);
      this.logger.log({
        msg: 'payment settled on return',
        paymentId: row.id,
        provider,
        status: remote.status,
      });
      return outcomeOf(remote.status);
    });
  }
}
