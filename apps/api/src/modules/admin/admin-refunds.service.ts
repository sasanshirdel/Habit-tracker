import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import {
  PaymentRefundService,
  RefundProviderUnavailable,
  RefundRefused,
  type RefundView,
} from '../billing/index.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminBillingService, type BillingActor } from './admin-billing.service.js';
import type {
  AdminRecentRefundsQuery,
  AdminRefundCreateInput,
  AdminRefundResult,
  AdminRefundView,
} from './admin-refunds.schemas.js';

const ACTION = 'admin.billing.refund_requested' as const;

const notFound = () => new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such payment.');

/** A refusal the admin console localises by `details.reason` (e.g. `provider_not_supported`). */
const refundRefused = (reason: string) =>
  new ApiException(HttpStatus.CONFLICT, 'ADMIN_REFUND_REFUSED', 'This refund is not possible.', {
    reason,
  });

export function toAdminRefundView(r: RefundView): AdminRefundView {
  return {
    id: r.id,
    paymentId: r.paymentId,
    userId: r.userId,
    provider: r.provider,
    providerRefundRef: r.providerRefundRef,
    amountMinor: r.amountMinor,
    currency: r.currency,
    status: r.status,
    reasonCode: r.reason,
    origin: r.origin,
    requestedBy: r.requestedBy,
    failureCode: r.failureCode,
    createdAt: r.createdAt,
    settledAt: r.settledAt,
  };
}

/**
 * The admin refund action (backlog P9-10 part 2 / P10-08 #94 part 3, ADR-0102). The controller
 * has already checked `payments.refund` (interim: Owner only, ROADMAP decision #92) and a fresh
 * step-up (catalogue).
 *
 * - **Request** goes through `PaymentRefundService.requestRefund` (ADR-0101): the server computes
 *   what is still refundable and refuses more; the amount is held in `payment_refunds` before
 *   Stripe is called with the request key as its idempotency key. The audit record
 *   (`admin.billing.refund_requested`, success or refused) is written **inside the hold
 *   transaction** through the service's hooks, so a reservation never exists without its record
 *   and a refused hold leaves only its refusal record. A provider refusal after the hold is
 *   audited separately (best effort; the refund row already says `failed`).
 * - **Replay**: the same `requestKey` answers the first refund with `changed: false` and writes
 *   nothing; reused for another payment or amount → refused `request_key_reused`.
 * - **Final state** is never taken from this answer: `pending` until signed webhooks settle it.
 * - Zarinpal has no refund API → refused `provider_not_supported` (manual refunds: #85 (1)).
 * - Audit details carry ids, amounts, codes and the admin's reason — never the provider's
 *   payload, the idempotency key or the customer's e-mail.
 */
@Injectable()
export class AdminRefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refunds: PaymentRefundService,
    private readonly auditLog: AdminAuditService,
    private readonly billing: AdminBillingService,
  ) {}

  async request(
    actor: BillingActor,
    paymentId: string,
    input: AdminRefundCreateInput,
  ): Promise<AdminRefundResult> {
    const auditActor = {
      type: 'admin',
      adminId: actor.adminId,
      sessionId: actor.sessionId,
    } as const;
    const base = {
      reason: input.reason,
      attemptId: input.requestKey,
      refundReason: input.reasonCode,
      requestedAmountMinor: input.amountMinor ?? null,
      actorRole: actor.role,
    };
    try {
      const result = await this.refunds.requestRefund(
        {
          paymentId,
          ...(input.amountMinor !== undefined ? { amountMinor: input.amountMinor } : {}),
          reason: input.reasonCode,
          requestKey: input.requestKey,
          requestedBy: `admin:${actor.adminId}`,
        },
        new Date(),
        {
          onHeld: (tx, refund, context) =>
            this.auditLog.record(
              {
                action: ACTION,
                outcome: 'success',
                actor: auditActor,
                target: { type: 'payment', id: refund.paymentId },
                details: {
                  ...base,
                  refundId: refund.id,
                  userId: refund.userId,
                  provider: refund.provider,
                  amountMinor: refund.amountMinor,
                  currency: refund.currency,
                  refundableBeforeMinor: context.refundableBeforeMinor,
                },
                before: { refundableMinor: context.refundableBeforeMinor },
                after: { refundableMinor: context.refundableBeforeMinor - refund.amountMinor },
              },
              tx,
            ),
          onRefused: (tx, refusal, payment) =>
            this.auditLog.record(
              {
                action: ACTION,
                outcome: 'refused',
                actor: auditActor,
                target: payment ? { type: 'payment', id: payment.id } : null,
                details: {
                  ...base,
                  refusal: refusal.reason,
                  provider: payment?.provider ?? null,
                },
              },
              tx,
            ),
        },
      );
      return { changed: !result.replayed, item: toAdminRefundView(result.refund) };
    } catch (error) {
      if (error instanceof RefundRefused) {
        if (error.reason === 'provider_refused') {
          // After the hold committed: the refund row is `failed`, its hold released.
          await this.auditLog.recordBestEffort({
            action: ACTION,
            outcome: 'refused',
            actor: auditActor,
            target: { type: 'payment', id: paymentId },
            details: {
              ...base,
              refusal: 'provider_refused',
              providerRefusal: error.providerCode ?? null,
            },
          });
        }
        if (error.reason === 'payment_not_found') throw notFound();
        throw refundRefused(error.reason);
      }
      if (error instanceof RefundProviderUnavailable) {
        // Still `requested` (amount held): retry with the same request key.
        throw new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'PAYMENT_UNAVAILABLE',
          'The payment provider is not available right now; retry with the same request key.',
          { refundId: error.refundId },
        );
      }
      throw error;
    }
  }

  async forPayment(actor: BillingActor, paymentId: string): Promise<{ items: AdminRefundView[] }> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: { id: true },
    });
    if (!payment) throw notFound();
    const items = (await this.refunds.listForPayment(paymentId)).map(toAdminRefundView);
    await this.billing.recordRead(
      actor,
      { view: 'payment_refunds', count: items.length },
      { type: 'payment', id: paymentId },
    );
    return { items };
  }

  async recent(
    actor: BillingActor,
    query: AdminRecentRefundsQuery,
  ): Promise<{ items: AdminRefundView[] }> {
    const items = (await this.refunds.listRecent(query.limit)).map(toAdminRefundView);
    await this.billing.recordRead(actor, { view: 'refunds', count: items.length });
    return { items };
  }
}
