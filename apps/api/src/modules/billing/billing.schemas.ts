import { z } from 'zod';
import {
  ENTITLEMENT_KEYS,
  PLAN_ASSIGNMENT_SOURCES,
  PLAN_ASSIGNMENT_STATUSES,
  PLAN_RENEWAL_MODES,
  PLAN_CURRENCIES,
  PLAN_PRICE_INTERVALS,
  type EntitlementKey,
} from '@habit/shared-types';
import { couponValidateSchema } from '@habit/shared-validation';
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
