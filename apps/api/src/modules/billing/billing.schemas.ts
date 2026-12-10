import { z } from 'zod';
import {
  BILLING_PAYMENT_PURPOSES,
  BILLING_PAYMENT_STATUSES,
  CHECKOUT_REFUSAL_REASONS,
  ENTITLEMENT_KEYS,
  PLAN_ASSIGNMENT_SOURCES,
  PLAN_ASSIGNMENT_STATUSES,
  PLAN_RENEWAL_MODES,
  PLAN_CURRENCIES,
  PLAN_PRICE_INTERVALS,
  type EntitlementKey,
} from '@habit/shared-types';
import { checkoutStartSchema, couponValidateSchema } from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Response schemas of the plan routes (backlog P9-01, ADR-0074); they mirror
 * `@habit/shared-types` (asserted in `billing.test.ts`).
 */

const planNamesSchema = z
  .strictObject({ en: z.string(), fa: z.string() })
  .meta({ description: 'The plan name in each language.' });

export const planEntitlementSchema = component(
  z.strictObject({
    key: z.string().meta({ description: 'Entitlement key, e.g. `habits.active.max`, `ai.coach`.' }),
    kind: z.enum(['boolean', 'limit']),
    enabled: z.boolean().nullable().meta({
      description: '`boolean` entitlements: whether the feature is included (else null).',
    }),
    limit: z.int().min(0).nullable().meta({
      description: '`limit` entitlements: the maximum; null = unlimited (or not a limit).',
    }),
  }),
  { id: 'PlanEntitlement', description: 'One thing a plan grants.' },
);

export const planPriceSchema = component(
  z.strictObject({
    currency: z.enum(PLAN_CURRENCIES),
    amountMinor: z
      .int()
      .min(0)
      .meta({ description: 'Integer minor units: IRR in rials, USD in cents. Never converted.' }),
    interval: z.enum(PLAN_PRICE_INTERVALS),
  }),
  { id: 'PlanPrice', description: 'An offered price of a plan version.' },
);

export const catalogPlanSchema = component(
  z.strictObject({
    key: z.string().meta({ description: 'Stable plan key, e.g. `free`, `pro`.' }),
    names: planNamesSchema,
    version: z.int().min(1).meta({ description: 'The published version shown.' }),
    entitlements: z.array(planEntitlementSchema),
    prices: z
      .array(planPriceSchema)
      .meta({ description: 'Offered prices only; empty while prices are undecided.' }),
  }),
  { id: 'CatalogPlan', description: 'A plan with its current published version.' },
);

export const planCatalogSchema = component(z.strictObject({ plans: z.array(catalogPlanSchema) }), {
  id: 'PlanCatalog',
  description: 'The active plans, in display order.',
});

export const accountPlanSchema = component(
  z.strictObject({
    plan: z
      .strictObject({ key: z.string(), names: planNamesSchema, version: z.int().min(1) })
      .nullable()
      .meta({ description: 'Your plan and the version you are on; null if none is configured.' }),
    assignment: z
      .strictObject({
        status: z.enum(PLAN_ASSIGNMENT_STATUSES),
        source: z.enum(PLAN_ASSIGNMENT_SOURCES),
        startsAt: z.iso.datetime(),
        endsAt: z.iso.datetime().nullable().meta({
          description: 'End of the current period; null = open-ended.',
        }),
        renewal: z.enum(PLAN_RENEWAL_MODES).meta({
          description: '`manual`: each period is renewed explicitly; `auto`: reserved.',
        }),
        graceEndsAt: z.iso.datetime().nullable().meta({
          description: '`past_due` / `grace`: the plan is kept until this instant; else null.',
        }),
      })
      .nullable()
      .meta({ description: 'Null = the default (free) plan, with no assignment.' }),
    entitlements: z.array(planEntitlementSchema),
    usage: z.strictObject({
      activeHabits: z.int().min(0),
      activeGoals: z.int().min(0),
    }),
  }),
  { id: 'AccountPlan', description: 'Your plan, what it grants, and your current usage.' },
);

/** `details` of the entitlement errors (P9-02, ADR-0075). */
export const entitlementErrorDetailsSchema = component(
  z.strictObject({
    key: z.enum(ENTITLEMENT_KEYS as [EntitlementKey, ...EntitlementKey[]]),
    limit: z.int().min(0).nullable().meta({
      description: '`ENTITLEMENT_LIMIT`: the plan maximum; `ENTITLEMENT_REQUIRED`: null.',
    }),
    current: z.int().min(0).nullable().meta({
      description: '`ENTITLEMENT_LIMIT`: your current count; `ENTITLEMENT_REQUIRED`: null.',
    }),
  }),
  {
    id: 'EntitlementErrorDetails',
    description:
      'Which entitlement refused the request, and the limit and count when it is a limit.',
  },
);

/**
 * 403 on a route that creates or uses something the user's plan limits (P9-02, ADR-0075), or
 * `CSRF_FAILED`. Never retry as is: the same request fails until the plan or the count changes.
 */
export const entitlementForbiddenErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['ENTITLEMENT_LIMIT', 'ENTITLEMENT_REQUIRED', 'CSRF_FAILED']),
    entitlementErrorDetailsSchema.optional(),
  ),
  {
    id: 'EntitlementForbiddenError',
    description:
      '403 `ENTITLEMENT_LIMIT` (one more would pass your plan limit; existing items stay usable) ' +
      'or `ENTITLEMENT_REQUIRED` (your plan does not include the feature), with ' +
      '`details { key, limit, current }`; or `CSRF_FAILED`. Permanent: not retryable as is.',
  },
);

/** `POST /billing/coupons/validate` body (P9-09, ADR-0081). */
export const couponValidateBodySchema = couponValidateSchema.meta({
  description:
    'The code as typed (case, spaces, hyphens and Persian digits are normalised) and the offered plan price to apply it to.',
});

export const couponQuoteSchema = component(
  z.strictObject({
    code: z.string().meta({ description: 'The normalised code (upper-case letters and digits).' }),
    planKey: z.string(),
    interval: z.enum(PLAN_PRICE_INTERVALS),
    currency: z.enum(PLAN_CURRENCIES),
    priceMinor: z.int().min(0).meta({ description: 'The offered price, integer minor units.' }),
    discountMinor: z.int().min(0).meta({ description: 'What the coupon takes off.' }),
    amountMinor: z
      .int()
      .min(0)
      .meta({ description: 'What would be charged: `priceMinor - discountMinor`.' }),
    minimumApplied: z.boolean().meta({
      description: 'True when the discount was reduced so the amount reaches the provider minimum.',
    }),
  }),
  { id: 'CouponQuote', description: 'A plan price with a coupon applied (nothing reserved).' },
);

/** 422 `COUPON_INVALID` (P9-09): one answer for every coupon that cannot be used. */
export const couponInvalidErrorSchema = component(
  errorEnvelopeWith(z.literal('COUPON_INVALID'), z.unknown().optional()),
  {
    id: 'CouponInvalidError',
    description:
      '422 `COUPON_INVALID`: the coupon cannot be used. The same answer for an unknown code and for every other reason, so it never reveals whether a code exists.',
  },
);

/** `POST /billing/checkout` body (P9-08, ADR-0082). */
export const checkoutStartBodySchema = checkoutStartSchema.meta({
  description:
    'The offered plan price to buy, an optional coupon code, and `checkoutKey`: a new UUID for each checkout attempt. No amount: the server prices the checkout.',
});

export const checkoutOptionsSchema = component(
  z.strictObject({
    currencies: z.array(z.enum(PLAN_CURRENCIES)).meta({
      description: 'Currencies with an enabled payment provider; empty while payments are off.',
    }),
    autoRenewal: z.array(z.enum(PLAN_CURRENCIES)).meta({
      description:
        'Currencies whose provider renews by itself (monthly / yearly prices without a coupon).',
    }),
  }),
  { id: 'CheckoutOptions', description: 'What can be paid right now.' },
);

export const checkoutStartedSchema = component(
  z.strictObject({
    paymentId: z.uuid(),
    provider: z.string(),
    redirectUrl: z.url().meta({
      description: 'The provider-hosted payment page; open it in the same tab, never store it.',
    }),
    purpose: z.enum(BILLING_PAYMENT_PURPOSES),
    renewal: z.enum(PLAN_RENEWAL_MODES),
    amountMinor: z.int().min(1).meta({ description: 'What will be charged, integer minor units.' }),
    currency: z.enum(PLAN_CURRENCIES),
    expiresAt: z.iso.datetime().nullable(),
  }),
  { id: 'CheckoutStarted', description: 'A started checkout: where to send the browser.' },
);

export const billingPaymentSchema = component(
  z.strictObject({
    id: z.uuid(),
    provider: z.string(),
    purpose: z.enum(BILLING_PAYMENT_PURPOSES),
    planKey: z.string().nullable(),
    status: z.enum(BILLING_PAYMENT_STATUSES),
    amountMinor: z.int().min(0),
    refundedMinor: z.int().min(0),
    currency: z.enum(PLAN_CURRENCIES),
    discountMinor: z.int().min(0).meta({ description: 'Coupon discount (0 without one).' }),
    couponCode: z.string().nullable(),
    periodEndsAt: z.iso.datetime().nullable().meta({
      description: 'The paid-through date this payment buys; null = open-ended or not known yet.',
    }),
    createdAt: z.iso.datetime(),
    settledAt: z.iso.datetime().nullable(),
  }),
  { id: 'BillingPayment', description: 'One payment of yours, and its receipt.' },
);

export const billingPaymentListSchema = component(
  z.strictObject({ payments: z.array(billingPaymentSchema) }),
  { id: 'BillingPaymentList', description: 'Your 50 most recent payments, newest first.' },
);

export const billingPortalSessionSchema = component(
  z.strictObject({
    url: z.url().meta({ description: 'Short-lived provider portal page; never store it.' }),
  }),
  { id: 'BillingPortalSession', description: 'The provider-hosted billing portal.' },
);

export const paymentIdParamSchema = z.uuid();

/** 409 `CHECKOUT_NOT_ALLOWED` / `CHECKOUT_IN_PROGRESS` / `IDEMPOTENCY_KEY_REUSED` (P9-08). */
export const checkoutConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['CHECKOUT_NOT_ALLOWED', 'CHECKOUT_IN_PROGRESS', 'IDEMPOTENCY_KEY_REUSED']),
    z
      .strictObject({
        reason: z.enum(CHECKOUT_REFUSAL_REASONS).optional(),
        paymentId: z.uuid().optional(),
      })
      .optional(),
  ),
  {
    id: 'CheckoutConflictError',
    description:
      '409 `CHECKOUT_NOT_ALLOWED` (`details.reason`: `provider_subscription`, `open_ended`, `canceled`, `suspended`, `plan_change`, `currency_mismatch`), `CHECKOUT_IN_PROGRESS` (another payment of yours is still open, `details.paymentId`; wait up to 20 minutes) or `IDEMPOTENCY_KEY_REUSED` (start with a new `checkoutKey`).',
  },
);

/** 422 on `POST /billing/checkout` (P9-08): `COUPON_INVALID` or `PRICE_NOT_OFFERED`. */
export const checkoutUnprocessableErrorSchema = component(
  errorEnvelopeWith(z.enum(['COUPON_INVALID', 'PRICE_NOT_OFFERED']), z.unknown().optional()),
  {
    id: 'CheckoutUnprocessableError',
    description:
      '422 `COUPON_INVALID` (the coupon cannot be used, same answer for every reason) or `PRICE_NOT_OFFERED` (that plan, interval or currency is not on sale).',
  },
);
