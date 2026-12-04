import { PaymentError } from './errors.js';
import type { PaymentCurrency } from './money.js';

/**
 * The explicit capability model (ADR-0077 §3). Every adapter **declares** what it can do; nothing
 * is assumed. Callers ask {@link supports} before offering a feature (auto-renew, a refund
 * button), and the gateway enforces {@link requireCapability} before every call, so a missing
 * capability fails as `CAPABILITY_NOT_SUPPORTED` instead of reaching a provider.
 *
 * A typical Iranian gateway is redirect + server verify, one-time only, IRR only, no webhook, no
 * recurring and limited refunds — see `IRAN_REDIRECT_GATEWAY_PROFILE` in the tests and ADR-0077;
 * no real gateway code exists (P9-05 / #81 after the owner chooses one).
 */
export const PAYMENT_CAPABILITIES = [
  /** One-time charge through a hosted checkout / redirect. */
  'one_time',
  /** Provider-run recurring billing (auto-renew). Without it renewal stays manual (ADR-0076). */
  'recurring',
  /** Refund of the whole captured amount. */
  'refund_full',
  /** Refund of part of the captured amount (implies `refund_full`). */
  'refund_partial',
  /** Provider calls us back (webhooks). Signature verification lands in P9-07. */
  'webhooks',
  /** Return-from-checkout followed by a server-to-server verify call. */
  'redirect_verify',
  /** The provider itself honours idempotency keys (we always send one regardless). */
  'native_idempotency',
  /** Provider-side trials. */
  'trials',
  /** Provider-side proration of plan changes. */
  'proration',
  /** Provider-hosted customer portal (manage card, cancel). */
  'customer_portal',
] as const;

export type PaymentCapability = (typeof PAYMENT_CAPABILITIES)[number];

export interface PaymentCapabilityProfile {
  /** The capability flags this adapter supports. Anything absent is unsupported. */
  readonly features: readonly PaymentCapability[];
  /** Currencies the adapter can charge in. */
  readonly currencies: readonly PaymentCurrency[];
  /** ISO 3166-1 alpha-2 regions it serves (informational; routing is per currency). */
  readonly regions: readonly string[];
}

/** A capability question: a feature flag, or "can it charge in this currency?". */
export type CapabilityQuery = PaymentCapability | { readonly currency: PaymentCurrency };

export function supports(profile: PaymentCapabilityProfile, query: CapabilityQuery): boolean {
  if (typeof query === 'string') {
    if (query === 'refund_full' && profile.features.includes('refund_partial')) return true;
    return profile.features.includes(query);
  }
  return profile.currencies.includes(query.currency);
}

/** Throws `CAPABILITY_NOT_SUPPORTED` naming the capability (never any payload). */
export function requireCapability(
  profile: PaymentCapabilityProfile,
  query: CapabilityQuery,
  provider?: string,
): void {
  if (supports(profile, query)) return;
  const capability = typeof query === 'string' ? query : `currency:${query.currency}`;
  throw new PaymentError('CAPABILITY_NOT_SUPPORTED', {
    ...(provider === undefined ? {} : { provider }),
    details: { capability },
  });
}

/** Normalises and freezes a profile; rejects unknown flags so typos cannot grant a capability. */
export function defineCapabilities(profile: PaymentCapabilityProfile): PaymentCapabilityProfile {
  for (const feature of profile.features) {
    if (!(PAYMENT_CAPABILITIES as readonly string[]).includes(feature)) {
      throw new Error(`Unknown payment capability "${String(feature)}".`);
    }
  }
  if (
    !profile.features.includes('redirect_verify') &&
    !profile.features.includes('webhooks') &&
    profile.features.length > 0
  ) {
    // A provider we can neither verify on return nor hear from could never confirm a payment.
    throw new Error('A payment adapter must declare redirect_verify, webhooks or both.');
  }
  return Object.freeze({
    features: Object.freeze([...new Set(profile.features)]),
    currencies: Object.freeze([...new Set(profile.currencies)]),
    regions: Object.freeze([...new Set(profile.regions)]),
  });
}

/** The empty profile of the disabled `none` adapter. */
export const NO_CAPABILITIES: PaymentCapabilityProfile = Object.freeze({
  features: Object.freeze([]),
  currencies: Object.freeze([]),
  regions: Object.freeze([]),
});
