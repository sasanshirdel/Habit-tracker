import type { PaymentPurpose, PaymentResult, PaymentStatus } from '@habit/payments';
import type { SubscriptionEvent } from '@habit/shared-types';
import type { DatabaseTransaction } from '../../database/index.js';
import { settleCouponForPaymentIn } from './coupon.service.js';
import { lifecycleInputForPayment } from './payments.providers.js';
import type { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Settling a `payments` row from a **server-side** provider answer (verify / status lookup) —
 * shared by the hourly reconciliation (P9-07, ADR-0078 §5) and the provider return callback
 * (P9-05, ADR-0079 §3), so both move the row and the subscription the same way.
 *
 * Callers lock the row (`SELECT … FOR UPDATE`) inside `tx`, check the amount and that the move
 * is forward (`isForward`), then call {@link applySettlementIn}: one update of the row and, when
 * the outcome changes state, the lifecycle event from `lifecycleInputForPayment` (event key
 * `pay:<provider>:<ref>:verify.<status>`, so a second settlement of the same payment is a
 * lifecycle replay and changes nothing, ADR-0076) and, since P9-09 (ADR-0081), the coupon
 * redemption of the payment (redeemed on success, released on failure).
 */
export interface LockedPaymentRow {
  id: string;
  user_id: string;
  provider: string;
  provider_ref: string;
  purpose: string;
  plan_key: string | null;
  amount_minor: bigint;
  currency: string;
  status: string;
  check_attempts: number;
  period_ends_at: Date | null;
  failure_code: string | null;
}

/** Selects and locks one payment row (the columns {@link LockedPaymentRow} names). */
export async function lockPaymentIn(
  tx: DatabaseTransaction,
  id: string,
): Promise<LockedPaymentRow | undefined> {
  const rows = await tx.$queryRaw<LockedPaymentRow[]>`
    SELECT id, user_id, provider, provider_ref, purpose, plan_key, amount_minor, currency,
           status, check_attempts, period_ends_at, failure_code
    FROM payments WHERE id = ${id}::uuid FOR UPDATE`;
  return rows[0];
}

/** Whether the provider's amount is exactly the one we recorded (never trust a different one). */
export function sameAmount(row: LockedPaymentRow, remote: PaymentResult): boolean {
  return (
    BigInt(remote.amount.amountMinor) === row.amount_minor &&
    remote.amount.currency === row.currency
  );
}

export async function applySettlementIn(
  tx: DatabaseTransaction,
  lifecycle: SubscriptionLifecycleService,
  row: LockedPaymentRow,
  remote: PaymentResult,
  now: Date,
  extra: { checkAttempts?: number } = {},
): Promise<void> {
  const status = remote.status;
  await tx.payment.update({
    where: { id: row.id },
    data: {
      status,
      ...(extra.checkAttempts === undefined ? {} : { checkAttempts: extra.checkAttempts }),
      nextCheckAt: null,
      settledAt: now,
      refundedMinor: BigInt(remote.refunded.amountMinor),
      failureCode: remote.failureCode?.slice(0, 64) ?? null,
    },
  });
  // P9-09 (ADR-0081): the coupon reserved for this payment is redeemed or released with it.
  await settleCouponForPaymentIn(tx, row.id, status, now);
  const purpose = row.purpose as PaymentPurpose;
  const input = lifecycleInputForPayment(
    {
      source: 'payment',
      status: status as PaymentStatus,
      purpose,
      provider: row.provider,
      ref: row.provider_ref,
    },
    status === 'succeeded'
      ? purpose === 'initial'
        ? row.period_ends_at
        : (row.period_ends_at ?? undefined)
      : undefined,
  );
  if (input !== null) {
    await lifecycle.applyIn(tx, {
      userId: row.user_id,
      event: input.event as SubscriptionEvent,
      eventKey: input.eventKey,
      source: input.source,
      ...(input.periodEnd === undefined ? {} : { periodEnd: input.periodEnd }),
      ...(row.plan_key ? { planKey: row.plan_key } : {}),
      now,
    });
  }
}
