import {
  ENTITLEMENT_KEYS,
  PLAN_CURRENCIES,
  PLAN_PRICE_INTERVALS,
  type EntitlementKey,
} from '@habit/shared-types';
import { z } from 'zod';
import { adminReasonSchema } from './admin-billing.schemas.js';

/**
 * Billing administration part 2 (backlog P10-08, ADR-0095) under `/api/v1/admin/billing`:
 * operations views (failed payments, webhook events that failed or wait, reconciliation status),
 * coupon administration and plan draft versions. Not in the OpenAPI document (ADR-0005). Money is
 * integer minor units with its currency (IRR in rials, USD in cents); instants are UTC ISO strings.
 */

const uuid = z.uuid();
const limitSchema = z.coerce.number().int().min(1).max(100).default(50);
const providerSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);

// ── Operations (read-only) ────────────────────────────────────────────────────────────────────

/** Webhook states an admin can list; `problems` (default) = `received` (stuck), `failed`, `dead`. */
export const ADMIN_WEBHOOK_FILTERS = [
  'problems',
  'received',
  'failed',
  'dead',
  'processed',
  'ignored',
] as const;

export const adminWebhookEventsQuerySchema = z.strictObject({
  status: z.enum(ADMIN_WEBHOOK_FILTERS).default('problems'),
  provider: providerSchema.optional(),
  cursor: uuid.optional(),
  limit: limitSchema,
});
export type AdminWebhookEventsQuery = z.output<typeof adminWebhookEventsQuerySchema>;

/**
 * Payment states of the operations view: `failed` (declined or canceled), `unreconciled` (still
 * pending and no longer checked — the reconciliation gave up), `pending` (all still pending).
 */
export const ADMIN_PAYMENT_PROBLEMS = ['failed', 'unreconciled', 'pending'] as const;
export type AdminPaymentProblem = (typeof ADMIN_PAYMENT_PROBLEMS)[number];

export const adminProblemPaymentsQuerySchema = z.strictObject({
  state: z.enum(ADMIN_PAYMENT_PROBLEMS).default('failed'),
  provider: providerSchema.optional(),
  cursor: uuid.optional(),
  limit: limitSchema,
});
export type AdminProblemPaymentsQuery = z.output<typeof adminProblemPaymentsQuerySchema>;

/**
 * A webhook event as the admin sees it: safe identifiers and normalised fields only — never the
 * payload (we never store it), its hash, the idempotency key the provider echoed back
 * (`payment_key`), the provider customer id or related provider ids. Users by id.
 */
export interface AdminWebhookEventView {
  id: string;
  provider: string;
  /** The provider's event id (to find the event in the provider's dashboard). */
  providerEventId: string;
  providerRef: string;
  kind: string;
  purpose: string;
  status: string;
  errorCode: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  amountMinor: number | null;
  currency: string | null;
  userId: string | null;
  paymentId: string | null;
  occurredAt: string;
  receivedAt: string;
  processedAt: string | null;
}

/** A payment in the operations view: the part 1 payment view plus reconciliation progress. */
export interface AdminProblemPaymentView {
  id: string;
  userId: string;
  provider: string;
  providerRef: string;
  purpose: string;
  status: string;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  failureCode: string | null;
  checkAttempts: number;
  nextCheckAt: string | null;
  createdAt: string;
  settledAt: string | null;
}

/** Counts behind the reconciliation (all derived from the database at read time). */
export interface AdminReconciliationView {
  /** When this summary was computed (server clock, UTC). */
  asOf: string;
  /** The hourly reconciliation job's schedule (cron, UTC) and its limits. */
  schedule: string;
  policy: { maxChecks: number; pendingAfterMinutes: number; webhookRetentionDays: number };
  payments: {
    /** Still `pending`. */
    pending: number;
    /** Pending and due for a re-check now. */
    dueForCheck: number;
    /** Pending and no longer checked (checks exhausted): needs a person. */
    unreconciled: number;
    /** Created at of the oldest pending payment, or null. */
    oldestPendingAt: string | null;
    /** Declined or canceled in the last 7 days (UTC, rolling). */
    failedLast7Days: number;
  };
  webhooks: {
    /** `received` and older than the stuck threshold (the request died mid-processing). */
    stuck: number;
    /** `failed` (will be retried). */
    failed: number;
    /** `dead` (retries exhausted; dead letter). */
    dead: number;
    /** `received` in total (including fresh ones still being processed). */
    received: number;
  };
}

// ── Coupons ───────────────────────────────────────────────────────────────────────────────────

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const planKeySchema = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);

/**
 * Create a coupon over HTTP: the same terms as the `coupons` CLI (ADR-0081 §6; checked again by
 * `couponCreateSchema`), plus the admin's reason and per-attempt request key. Terms are immutable
 * after creation (database trigger) — there is no edit route.
 */
export const adminCouponCreateBodySchema = z.strictObject({
  code: z.string().trim().min(1).max(64),
  percentOff: z.number().int().min(1).max(99).optional(),
  amountOffIrr: z.number().int().positive().multipleOf(10).max(1_000_000_000_000).optional(),
  amountOffUsd: z.number().int().positive().max(100_000_000).optional(),
  planKeys: z.array(planKeySchema).max(16).optional(),
  intervals: z.array(z.enum(PLAN_PRICE_INTERVALS)).max(3).optional(),
  validFrom: day.optional(),
  validUntil: day.optional(),
  maxRedemptions: z.number().int().min(1).max(1_000_000).optional(),
  perUserLimit: z.number().int().min(1).max(100).optional(),
  firstTimeOnly: z.boolean().optional(),
  description: z.string().trim().min(1).max(200).optional(),
  reason: adminReasonSchema,
  requestKey: uuid,
});
export type AdminCouponCreateInput = z.output<typeof adminCouponCreateBodySchema>;

export const adminCouponDeactivateBodySchema = z.strictObject({
  reason: adminReasonSchema,
  requestKey: uuid,
});
export type AdminCouponDeactivateInput = z.output<typeof adminCouponDeactivateBodySchema>;

export const adminCouponIdParamSchema = uuid;

export interface AdminCouponView {
  id: string;
  code: string;
  kind: string;
  percentOff: number | null;
  amountOffIrr: number | null;
  amountOffUsd: number | null;
  planKeys: string[];
  intervals: string[];
  validFrom: string | null;
  validUntil: string | null;
  maxRedemptions: number | null;
  perUserLimit: number;
  firstTimeOnly: boolean;
  active: boolean;
  /** Places held (reserved + redeemed). */
  claimed: number;
  redeemed: number;
  description: string | null;
  /** The operator (CLI `--actor`) or `admin:<adminId>`. */
  createdBy: string;
  createdAt: string;
  deactivatedAt: string | null;
}

// ── Plan draft versions ───────────────────────────────────────────────────────────────────────

const entitlementValue = z.union([z.boolean(), z.number().int().min(0).max(1e15), z.null()]);

export const adminDraftPriceSchema = z.strictObject({
  currency: z.enum(PLAN_CURRENCIES),
  interval: z.enum(PLAN_PRICE_INTERVALS),
  /** Integer minor units (IRR rials — a whole number of Toman, USD cents). */
  amountMinor: z.number().int().min(0).max(1e15),
  /** On sale once the version is published. */
  active: z.boolean(),
});
export type AdminDraftPriceInput = z.output<typeof adminDraftPriceSchema>;

/**
 * A new draft version of a plan: starts as a copy of the plan's published version (or its newest
 * version when none is published); `entitlements` overrides single values, `prices` — when given —
 * replaces the whole price list. Published versions are never edited (database trigger).
 */
export const adminPlanDraftBodySchema = z.strictObject({
  notes: z.string().trim().min(1).max(500).optional(),
  entitlements: z
    .partialRecord(
      z.enum(ENTITLEMENT_KEYS as unknown as [EntitlementKey, ...EntitlementKey[]]),
      entitlementValue,
    )
    .optional(),
  prices: z.array(adminDraftPriceSchema).max(12).optional(),
  reason: adminReasonSchema,
  requestKey: uuid,
});
export type AdminPlanDraftInput = z.output<typeof adminPlanDraftBodySchema>;

/** Publish or discard a draft version. */
export const adminPlanVersionActionBodySchema = z.strictObject({
  reason: adminReasonSchema,
  requestKey: uuid,
});
export type AdminPlanVersionActionInput = z.output<typeof adminPlanVersionActionBodySchema>;

export const adminPlanKeyParamSchema = planKeySchema;
export const adminPlanVersionIdParamSchema = uuid;

/** The answer of a plan or coupon write: whether this request changed anything. */
export interface AdminChangeResult<T> {
  changed: boolean;
  item: T;
}
