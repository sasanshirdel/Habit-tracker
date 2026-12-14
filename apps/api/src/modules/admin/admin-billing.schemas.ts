import { BILLING_PAYMENT_STATUSES, PLAN_ASSIGNMENT_STATUSES } from '@habit/shared-types';
import { z } from 'zod';

/**
 * Admin billing (backlog P10-08 part 1, ADR-0092) under `/api/v1/admin/billing`: read-only plans,
 * prices, subscriptions and payments; payment gateway on/off switches; an audited manual plan
 * grant / revoke for one user. Not in the OpenAPI document (ADR-0005). Money is integer minor
 * units with its currency; instants are UTC ISO strings.
 */

/** Providers an admin may switch (never `none`). */
export const ADMIN_SWITCHABLE_PROVIDERS = ['zarinpal', 'stripe', 'fake'] as const;
export type AdminSwitchableProvider = (typeof ADMIN_SWITCHABLE_PROVIDERS)[number];

export const adminGatewayParamSchema = z.enum(ADMIN_SWITCHABLE_PROVIDERS);
export const adminGatewayBodySchema = z.strictObject({ enabled: z.boolean() });
export type AdminGatewayInput = z.output<typeof adminGatewayBodySchema>;

const uuid = z.uuid();
const cursorSchema = uuid.optional();
const limitSchema = z.coerce.number().int().min(1).max(100).default(50);

export const adminSubscriptionsQuerySchema = z.strictObject({
  status: z.enum(PLAN_ASSIGNMENT_STATUSES).optional(),
  userId: uuid.optional(),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type AdminSubscriptionsQuery = z.output<typeof adminSubscriptionsQuerySchema>;

export const adminPaymentsQuerySchema = z.strictObject({
  status: z.enum(BILLING_PAYMENT_STATUSES).optional(),
  provider: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
  userId: uuid.optional(),
  cursor: cursorSchema,
  limit: limitSchema,
});
export type AdminPaymentsQuery = z.output<typeof adminPaymentsQuerySchema>;

/**
 * User lookup: exactly one of an account id or an exact e-mail address (case-insensitive, as
 * stored). No partial or fuzzy search (that is P10-07's user directory).
 */
export const adminBillingUserLookupSchema = z
  .strictObject({
    userId: uuid.optional(),
    email: z.string().trim().min(3).max(254).includes('@').optional(),
  })
  .refine((q) => (q.userId === undefined) !== (q.email === undefined), {
    message: 'exactly one of userId or email',
  });
export type AdminBillingUserLookup = z.output<typeof adminBillingUserLookupSchema>;

export const adminUserIdParamSchema = uuid;

/**
 * Why an admin made a change: plain text, 3–200 characters, no control characters (stored in the
 * audit log). Shared by billing (P10-08) and user management (P10-07).
 */
export const adminReasonSchema = z
  .string()
  .trim()
  .min(3)
  .max(200)
  // eslint-disable-next-line no-control-regex -- refuses control characters in a reason
  .regex(/^[^\u0000-\u001F\u007F]*$/, 'no control characters');

/** Longest manual grant (days); open-ended grants are not offered (ROADMAP decision #82). */
export const ADMIN_GRANT_MAX_DAYS = 366;

export const adminPlanGrantBodySchema = z.strictObject({
  planKey: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  days: z.number().int().min(1).max(ADMIN_GRANT_MAX_DAYS),
  reason: adminReasonSchema,
  /** Client-generated per attempt: a retried request with the same key changes nothing twice. */
  requestKey: uuid,
});
export type AdminPlanGrantInput = z.output<typeof adminPlanGrantBodySchema>;

export const adminPlanRevokeBodySchema = z.strictObject({
  reason: adminReasonSchema,
  requestKey: uuid,
});
export type AdminPlanRevokeInput = z.output<typeof adminPlanRevokeBodySchema>;

export interface AdminPlanPriceView {
  currency: string;
  /** Integer minor units (IRR rials, USD cents). Immutable once the version is published. */
  amountMinor: number;
  interval: string;
  active: boolean;
  placeholder: boolean;
}

export interface AdminPlanVersionView {
  id: string;
  version: number;
  status: string;
  publishedAt: string | null;
  retiredAt: string | null;
  entitlements: { key: string; kind: string; enabled: boolean | null; limit: number | null }[];
  prices: AdminPlanPriceView[];
  /** Live subscriptions on this version. */
  liveSubscriptions: number;
}

export interface AdminPlanView {
  key: string;
  names: { en: string; fa: string };
  active: boolean;
  versions: AdminPlanVersionView[];
}

export interface AdminSubscriptionView {
  id: string;
  userId: string;
  planKey: string;
  planVersion: number;
  status: string;
  source: string;
  renewal: string;
  startsAt: string;
  endsAt: string | null;
  graceEndsAt: string | null;
  updatedAt: string;
}

export interface AdminPaymentView {
  id: string;
  userId: string;
  provider: string;
  /** The provider's opaque reference (to find the payment in the provider's dashboard). */
  providerRef: string;
  purpose: string;
  planKey: string | null;
  billingInterval: string | null;
  status: string;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  failureCode: string | null;
  createdAt: string;
  settledAt: string | null;
}

export interface AdminPage<T> {
  items: T[];
  /** Pass as `cursor` for the next (older) page; null at the end. */
  nextCursor: string | null;
}

/**
 * A payment gateway as the admin sees it. Never a credential: `configured` only says whether the
 * environment / secret store configures the provider (and routes a currency to it).
 */
export interface AdminGatewayView {
  provider: string;
  configured: boolean;
  /** `sandbox` / `test` / `production` / `live` when configured, else null. */
  mode: string | null;
  /** Currencies the environment routes to this provider. */
  currencies: string[];
  /** The admin switch (no stored switch = on). */
  enabled: boolean;
  /** Whether new checkouts can use it now: configured and switched on. */
  open: boolean;
  updatedAt: string | null;
}

export interface AdminSubscriptionEventView {
  event: string;
  fromStatus: string | null;
  toStatus: string;
  source: string;
  occurredAt: string;
}

export interface AdminBillingAccountView {
  userId: string;
  /** The current (live or still-in-force canceled) subscription; null = free plan. */
  current: AdminSubscriptionView | null;
  /** Whether a provider-side subscription is still live (auto renewal). */
  providerSubscriptionLive: boolean;
  subscriptions: AdminSubscriptionView[];
  events: AdminSubscriptionEventView[];
  payments: AdminPaymentView[];
}
