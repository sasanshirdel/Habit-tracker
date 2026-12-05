import type { PaymentPurpose, PaymentStatus, PaymentWebhookKind } from './types.js';

/**
 * Provider outcome → subscription lifecycle event (P9-03, ADR-0076; ADR-0077 §10). The names are
 * a subset of `SUBSCRIPTION_EVENTS` in the API (`@habit/api` asserts the subset in a unit test, so
 * this package stays free of workspace dependencies).
 *
 * | outcome                              | purpose  | event            |
 * | ------------------------------------ | -------- | ---------------- |
 * | payment succeeded                    | initial  | `activate`       |
 * | payment succeeded / renewal webhook  | renewal  | `renew`          |
 * | payment succeeded                    | recovery | `recover`        |
 * | renewal failed / declined on renewal | renewal  | `payment_failed` |
 * | refunded (full)                      | any      | `refund`         |
 * | provider subscription canceled       | any      | `cancel`         |
 * | provider subscription resumed (P9-06)| any      | `resume`         |
 * | provider subscription ended (P9-06)  | any      | `expire`         |
 * | pending, canceled checkout, declined initial/recovery, partial refund | — | none |
 *
 * A declined *initial* checkout creates nothing (there is no subscription yet); a partial refund
 * is a money event, not a state change.
 */
export const PAYMENT_LIFECYCLE_EVENTS = [
  'activate',
  'renew',
  'recover',
  'payment_failed',
  'refund',
  'cancel',
  'resume',
  'expire',
] as const;
export type PaymentLifecycleEvent = (typeof PAYMENT_LIFECYCLE_EVENTS)[number];

export type PaymentOutcome =
  | { readonly source: 'payment'; readonly status: PaymentStatus; readonly purpose: PaymentPurpose }
  | {
      readonly source: 'webhook';
      readonly kind: PaymentWebhookKind;
      readonly purpose: PaymentPurpose;
    };

export function lifecycleEventFor(outcome: PaymentOutcome): PaymentLifecycleEvent | null {
  if (outcome.source === 'payment') {
    switch (outcome.status) {
      case 'succeeded':
        return successEvent(outcome.purpose);
      case 'declined':
        return outcome.purpose === 'renewal' ? 'payment_failed' : null;
      case 'refunded':
        return 'refund';
      default:
        return null;
    }
  }
  switch (outcome.kind) {
    case 'payment.succeeded':
      return successEvent(outcome.purpose);
    case 'subscription.renewed':
      return 'renew';
    case 'payment.declined':
      return outcome.purpose === 'renewal' ? 'payment_failed' : null;
    case 'subscription.renewal_failed':
      return 'payment_failed';
    case 'payment.refunded':
      return 'refund';
    case 'subscription.canceled':
      return 'cancel';
    case 'subscription.resumed':
      return 'resume';
    case 'subscription.ended':
      return 'expire';
    default:
      return null;
  }
}

function successEvent(purpose: PaymentPurpose): PaymentLifecycleEvent {
  return purpose === 'initial' ? 'activate' : purpose === 'renewal' ? 'renew' : 'recover';
}

/**
 * The lifecycle `event_key` for a provider outcome (ADR-0076 idempotency): one provider event or
 * one verified payment maps to exactly one key, so a replayed webhook or a double verify can
 * never apply a transition twice. ≤ 200 chars, no PII.
 */
export function paymentEventKey(provider: string, ref: string, kind: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64);
  return `pay:${clean(provider)}:${clean(ref)}:${clean(kind)}`;
}
