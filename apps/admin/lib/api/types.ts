/**
 * Response shapes of the admin API the console reads (mirrors `apps/api/src/modules/admin/
 * admin.schemas.ts`; admin routes are not in the OpenAPI document, ADR-0005).
 */
export interface AdminSession {
  readonly admin: { readonly id: string; readonly email: string; readonly role: string } | null;
  readonly permissions: readonly string[];
  readonly stepUpExpiresAt: string | null;
  readonly mfaVerified: boolean;
  readonly expiresAt: string;
  readonly idleExpiresAt: string;
  readonly csrfToken: string;
}

export interface LoginResponse {
  readonly mfaRequired: boolean;
  readonly expiresAt: string;
  readonly csrfToken: string;
}

export interface MfaStatus {
  readonly totp: { readonly enrolled: boolean; readonly pending: boolean };
  readonly passkeys: { readonly count: number; readonly available: boolean };
  readonly recoveryCodesRemaining: number;
  readonly enrolmentRequired: boolean;
}

export interface MfaCompleted {
  readonly mfaVerified: true;
  readonly expiresAt: string;
  readonly csrfToken: string;
  readonly recoveryCodes?: readonly string[];
}

export interface StepUpResponse {
  readonly stepUpExpiresAt: string;
  readonly expiresAt: string;
  readonly csrfToken: string;
}

export interface PasskeyView {
  readonly id: string;
  readonly name: string;
  readonly transports: readonly string[];
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface PasskeyRegistered {
  readonly passkey: PasskeyView;
  readonly mfaVerified?: true;
  readonly csrfToken?: string;
  readonly recoveryCodes?: readonly string[];
}

export interface EnrolmentStart {
  readonly secret: string;
  readonly otpauthUri: string;
  readonly expiresAt: string;
}

export interface EnrolmentComplete {
  readonly status: 'active';
  readonly recoveryCodes: readonly string[];
}

export const ADMIN_ROLES = [
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_STATUSES = ['pending', 'active', 'disabled'] as const;

export interface AdminSummary {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  readonly status: string;
  readonly mfaEnrolled: boolean;
  readonly createdAt: string;
}

export interface Invitation {
  readonly admin?: AdminSummary;
  readonly enrolmentToken: string;
  readonly expiresAt: string;
}

export interface AuditEvent {
  readonly id: string;
  readonly occurredAt: string;
  readonly action: string;
  readonly outcome: string;
  readonly actor: {
    readonly type: string;
    readonly adminId: string | null;
    readonly label: string | null;
    readonly sessionId: string | null;
  };
  readonly target: { readonly type: string; readonly id: string } | null;
  readonly request: {
    readonly id: string | null;
    readonly ipPrefix: string | null;
    readonly userAgent: string | null;
    readonly host: string | null;
  };
  readonly details: Record<string, unknown>;
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  readonly chained: boolean;
}

export interface AuditPage {
  readonly data: readonly AuditEvent[];
  readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean };
}

/* ---- Owner dashboard metrics (P10-06 part 2, `GET /admin/dashboard/*`, ADR-0090) ---- */

export interface UnavailableMetric {
  readonly status: 'unavailable';
  readonly reason: 'no_source' | 'no_denominator';
}

export type RateMetric =
  | {
      readonly status: 'ok';
      readonly numerator: number;
      readonly denominator: number;
      readonly rate: number;
    }
  | (UnavailableMetric & { readonly numerator: number; readonly denominator: number });

export interface CurrencyRevenue {
  readonly currency: string;
  readonly recurringSubscribers: number;
  /** Integer minor units as a decimal string (rials for IRR, cents for USD). */
  readonly mrrMinor: string;
  readonly arrMinor: string;
  readonly lifetimeCustomers: number;
  readonly unknownIntervalSubscribers: number;
}

export interface DashboardOverview {
  readonly definitionsVersion: number;
  readonly generatedAt: string;
  readonly users: {
    readonly total: number;
    readonly pendingDeletion: number;
    readonly active: { readonly dau: number; readonly wau: number; readonly mau: number };
  };
  readonly subscriptions: {
    readonly byStatus: Readonly<Record<string, number>>;
    readonly paying: number;
    readonly unpaid: number;
  };
  readonly revenue: { readonly byCurrency: readonly CurrencyRevenue[] };
  readonly unavailable: Readonly<Record<string, UnavailableMetric>>;
}

export interface MoneyByCurrency {
  readonly currency: string;
  readonly amountMinor: string;
}

export interface DashboardPeriod {
  readonly definitionsVersion: number;
  readonly generatedAt: string;
  readonly period: {
    readonly from: string;
    readonly to: string;
    readonly startsAt: string;
    readonly endsAt: string;
  };
  readonly registrations: {
    readonly total: number;
    readonly daily: readonly { readonly day: string; readonly count: number }[];
  };
  readonly churn: RateMetric & {
    readonly subscribersAtStart: number;
    readonly subscribersAtEnd: number;
  };
  readonly conversion: RateMetric & { readonly newPayingCustomers: number };
  readonly payments: {
    readonly successRate: RateMetric;
    readonly pending: number;
    readonly byProvider: readonly {
      readonly provider: string;
      readonly successRate: RateMetric;
      readonly pending: number;
    }[];
    readonly paidMinor: readonly MoneyByCurrency[];
    readonly refundedMinor: readonly MoneyByCurrency[];
  };
  readonly ai: {
    readonly requests: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly blocked: number;
    readonly users: number;
    readonly inputTokens: string;
    readonly outputTokens: string;
    readonly totalTokens: string;
    readonly costMicros: readonly { readonly currency: string; readonly amountMicros: string }[];
    readonly errorRate: RateMetric;
    readonly providers: readonly string[];
  };
}

export interface DashboardHealth {
  readonly generatedAt: string;
  readonly database: 'up' | 'down';
  readonly redis: 'up' | 'down';
  readonly webhookBacklog: number | null;
  readonly webhookDeadLast7Days: number | null;
  readonly paymentsPendingOverOneHour: number | null;
}

/** `GET /admin/system/modules` item (P10-12 part 1, ADR-0091). */
export interface SystemModuleSetting {
  readonly key: string;
  /** Core modules are always on and cannot be switched off. */
  readonly core: boolean;
  readonly enabled: boolean;
  readonly defaultEnabled: boolean;
  readonly updatedAt: string | null;
}

/** `GET` / `PUT /admin/system/maintenance` (P10-12 part 1, ADR-0091). */
export interface MaintenanceSetting {
  readonly enabled: boolean;
  readonly message: { readonly en: string | null; readonly fa: string | null };
  readonly retryAfterSeconds: number | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
}

/** `GET /admin/system/jobs` (P10-12 part 2, ADR-0093). */
export interface SystemQueues {
  readonly items: readonly {
    readonly name: string;
    readonly paused: boolean;
    readonly counts: {
      readonly waiting: number;
      readonly active: number;
      readonly delayed: number;
      readonly failed: number;
      readonly completed: number;
    };
  }[];
  readonly retention: { readonly failedDays: number; readonly completedHours: number };
}

/** `GET /admin/system/jobs/:queue/failed` item: never a payload value, a redacted reason only. */
export interface FailedJob {
  readonly id: string;
  readonly name: string | null;
  readonly attemptsMade: number;
  readonly maxAttempts: number;
  readonly createdAt: string | null;
  readonly processedAt: string | null;
  readonly failedAt: string | null;
  readonly reason: string | null;
  readonly payloadKeys: readonly string[];
}

/** `POST /admin/system/jobs/:queue/failed/:jobId/retry`. */
export interface JobRetryResult {
  readonly queue: string;
  readonly id: string;
  readonly retried: boolean;
  readonly state: string;
}

/** `GET /admin/system/errors`: identifiers only (route template, codes, error class). */
export interface SystemErrors {
  readonly hours: number;
  readonly retentionDays: number;
  readonly total: number;
  readonly groups: readonly {
    readonly method: string;
    readonly route: string | null;
    readonly status: number;
    readonly code: string;
    readonly errorClass: string | null;
    readonly errorCode: string | null;
    readonly count: number;
    readonly firstSeenAt: string;
    readonly lastSeenAt: string;
  }[];
  readonly recent: readonly {
    readonly id: string;
    readonly occurredAt: string;
    readonly requestId: string;
    readonly method: string;
    readonly route: string | null;
    readonly status: number;
    readonly code: string;
    readonly errorClass: string | null;
    readonly errorCode: string | null;
  }[];
}

/** `GET /admin/billing/plans` item (P10-08 part 1, ADR-0092). Prices in integer minor units. */
export interface BillingPlan {
  readonly key: string;
  readonly names: { readonly en: string; readonly fa: string };
  readonly active: boolean;
  readonly versions: readonly {
    readonly id: string;
    readonly version: number;
    readonly status: string;
    readonly publishedAt: string | null;
    readonly retiredAt: string | null;
    readonly entitlements: readonly {
      readonly key: string;
      readonly kind: string;
      readonly enabled: boolean | null;
      readonly limit: number | null;
    }[];
    readonly prices: readonly {
      readonly currency: string;
      readonly amountMinor: number;
      readonly interval: string;
      readonly active: boolean;
      readonly placeholder: boolean;
    }[];
    readonly liveSubscriptions: number;
  }[];
}

/** A payment gateway: on/off and whether it is configured — never a credential (ADR-0092). */
export interface BillingGateway {
  readonly provider: string;
  readonly configured: boolean;
  readonly mode: string | null;
  readonly currencies: readonly string[];
  readonly enabled: boolean;
  readonly open: boolean;
  readonly updatedAt: string | null;
}

export interface BillingSubscription {
  readonly id: string;
  readonly userId: string;
  readonly planKey: string;
  readonly planVersion: number;
  readonly status: string;
  readonly source: string;
  readonly renewal: string;
  readonly startsAt: string;
  readonly endsAt: string | null;
  readonly graceEndsAt: string | null;
  readonly updatedAt: string;
}

export interface BillingPayment {
  readonly id: string;
  readonly userId: string;
  readonly provider: string;
  readonly providerRef: string;
  readonly purpose: string;
  readonly planKey: string | null;
  readonly billingInterval: string | null;
  readonly status: string;
  readonly amountMinor: number;
  readonly refundedMinor: number;
  readonly currency: string;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

/** Refund statuses (ADR-0101): final ones arrive only by signed provider webhook. */
export type BillingRefundStatus = 'requested' | 'pending' | 'succeeded' | 'failed' | 'canceled';

/** The provider reason codes the admin refund action sends (ADR-0102; Stripe's enum). */
export const BILLING_REFUND_REASON_CODES = [
  'requested_by_customer',
  'duplicate',
  'fraudulent',
] as const;
export type BillingRefundReasonCode = (typeof BILLING_REFUND_REASON_CODES)[number];

/**
 * A refund as the admin sees it (`GET /admin/billing/payments/:paymentId/refunds`,
 * `GET /admin/billing/refunds`; P9-10 part 2, ADR-0102). Integer minor units in the payment's
 * currency; never the idempotency key.
 */
export interface BillingRefund {
  readonly id: string;
  readonly paymentId: string;
  readonly userId: string;
  readonly provider: string;
  readonly providerRefundRef: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: BillingRefundStatus | (string & {});
  readonly reasonCode: string | null;
  readonly origin: 'api' | 'provider' | (string & {});
  /** Actor string (`admin:<id>`), `null` for a refund made at the provider. */
  readonly requestedBy: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

/** `POST /admin/billing/payments/:paymentId/refunds` body (`payments.refund`, step-up). */
export interface BillingRefundRequest {
  /** Omitted = everything still refundable, computed by the server. */
  readonly amountMinor?: number;
  readonly reasonCode: BillingRefundReasonCode;
  readonly reason: string;
  readonly requestKey: string;
}

export interface BillingPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/** `GET /admin/billing/users/lookup` and the answer of a plan grant / revoke. */
export interface BillingAccount {
  readonly userId: string;
  readonly current: BillingSubscription | null;
  readonly providerSubscriptionLive: boolean;
  readonly subscriptions: readonly BillingSubscription[];
  readonly events: readonly {
    readonly event: string;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly source: string;
    readonly occurredAt: string;
  }[];
  readonly payments: readonly BillingPayment[];
}

/** An account in the admin user directory (P10-07 part 1, ADR-0094). Metadata only. */
export interface AdminUserSummary {
  readonly id: string;
  /** Masked (`s***@e***.com`) unless the role holds `users.email.read`. */
  readonly email: string;
  readonly emailMasked: boolean;
  readonly emailVerified: boolean;
  readonly status: 'active' | 'suspended';
  readonly createdAt: string;
  readonly locale: string | null;
  readonly plan: { readonly key: string; readonly status: string } | null;
  /** UTC day `YYYY-MM-DD`. */
  readonly lastActiveOn: string | null;
}

/** `GET /admin/users/:id`. */
export interface AdminUserDetail extends AdminUserSummary {
  readonly suspendedAt: string | null;
  readonly activeSessions: number;
}

/** `GET /admin/users`. */
export interface AdminUserList {
  readonly items: readonly AdminUserSummary[];
  readonly nextCursor: string | null;
}

/** Answer of suspend / restore / sign-out. */
export interface AdminUserActionResult {
  readonly changed: boolean;
  readonly user: AdminUserDetail;
}

/** `GET /admin/billing/operations/reconciliation` (P10-08 part 2, ADR-0095). */
export interface BillingReconciliation {
  readonly asOf: string;
  readonly schedule: string;
  readonly policy: {
    readonly maxChecks: number;
    readonly pendingAfterMinutes: number;
    readonly webhookRetentionDays: number;
  };
  readonly payments: {
    readonly pending: number;
    readonly dueForCheck: number;
    readonly unreconciled: number;
    readonly oldestPendingAt: string | null;
    readonly failedLast7Days: number;
  };
  readonly webhooks: {
    readonly stuck: number;
    readonly failed: number;
    readonly dead: number;
    readonly received: number;
  };
}

/** A webhook event of the operations view: identifiers only, never a payload or a key. */
export interface BillingWebhookEvent {
  readonly id: string;
  readonly provider: string;
  readonly providerEventId: string;
  readonly providerRef: string;
  readonly kind: string;
  readonly purpose: string;
  readonly status: string;
  readonly errorCode: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly amountMinor: number | null;
  readonly currency: string | null;
  readonly userId: string | null;
  readonly paymentId: string | null;
  readonly occurredAt: string;
  readonly receivedAt: string;
  readonly processedAt: string | null;
}

/** A failed / pending payment of the operations view. */
export interface BillingProblemPayment {
  readonly id: string;
  readonly userId: string;
  readonly provider: string;
  readonly providerRef: string;
  readonly purpose: string;
  readonly status: string;
  readonly amountMinor: number;
  readonly refundedMinor: number;
  readonly currency: string;
  readonly failureCode: string | null;
  readonly checkAttempts: number;
  readonly nextCheckAt: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

/** `GET /admin/billing/coupons` item. Amounts in integer minor units (IRR rials, USD cents). */
export interface BillingCoupon {
  readonly id: string;
  readonly code: string;
  readonly kind: string;
  readonly percentOff: number | null;
  readonly amountOffIrr: number | null;
  readonly amountOffUsd: number | null;
  readonly planKeys: readonly string[];
  readonly intervals: readonly string[];
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly maxRedemptions: number | null;
  readonly perUserLimit: number;
  readonly firstTimeOnly: boolean;
  readonly active: boolean;
  readonly claimed: number;
  readonly redeemed: number;
  readonly description: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly deactivatedAt: string | null;
}

/** The answer of a part 2 write: whether this request changed anything, and the item now. */
export interface BillingChange<T> {
  readonly changed: boolean;
  readonly item: T;
}

/** One AI setting (P10-09, ADR-0096): enforced value, environment value, admin override. */
export interface AiSettingValue<T> {
  readonly effective: T;
  readonly environment: T;
  readonly override: T | null;
}

/** `GET /admin/ai/config`. Never a key: only whether one is configured. */
export interface AiConsoleConfig {
  readonly provider: {
    readonly id: string;
    readonly configured: boolean;
    readonly apiKeyConfigured: boolean;
    readonly adminEnabled: boolean;
    readonly enabled: boolean;
  };
  readonly model: {
    readonly effective: string | null;
    readonly environment: string | null;
    readonly override: string | null;
    readonly options: readonly string[];
  };
  readonly limits: {
    readonly dailyRequests: AiSettingValue<number>;
    readonly dailyTokens: AiSettingValue<number>;
    readonly monthlyRequests: AiSettingValue<number>;
    readonly monthlyTokens: AiSettingValue<number>;
  };
  readonly ratePerMinute: AiSettingValue<number>;
  readonly budgetMonthlyMicros: AiSettingValue<number | null>;
  readonly currency: string;
  readonly planQuotas: readonly {
    readonly planKey: string;
    readonly version: number;
    readonly monthlyRequests: number | null;
    readonly monthlyTokens: number | null;
  }[];
  readonly killSwitch: { readonly module: 'ai_coach'; readonly enabled: boolean };
  readonly updatedAt: string | null;
}

export interface AiCost {
  readonly currency: string;
  readonly micros: number;
}

export interface AiCounts {
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly blocked: number;
  readonly contentRefused: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: readonly AiCost[];
}

/** `GET /admin/ai/usage?days` — aggregates only. */
export interface AiConsoleUsage {
  readonly days: number;
  readonly from: string;
  readonly to: string;
  readonly totals: AiCounts & { readonly users: number };
  readonly daily: readonly (AiCounts & { readonly day: string })[];
  readonly models: readonly (AiCounts & {
    readonly provider: string;
    readonly model: string | null;
  })[];
  readonly features: readonly (AiCounts & { readonly feature: string })[];
  readonly errors: readonly { readonly code: string; readonly count: number }[];
}

/** `GET /admin/ai/users/:userId/usage?days` — one account's counts by id. */
export interface AiConsoleUserUsage {
  readonly userId: string;
  readonly days: number;
  readonly totals: AiCounts;
}

/** `GET /admin/ai/prompts` item: versions without the template text. */
export interface AiConsolePrompt {
  readonly key: string;
  readonly activeVersion: number | null;
  readonly versions: readonly {
    readonly version: number;
    readonly active: boolean;
    readonly outputSchema: string | null;
    readonly modelHint: string | null;
    readonly templateLength: number;
    readonly createdAt: string;
  }[];
}

// ── Help content (P10-10 part 1, ADR-0097) ──────────────────────────────────────────────────

export type ContentEntryKind = 'faq' | 'help_article';
export type ContentVersionStatus = 'draft' | 'published' | 'archived';

/** The bilingual text of one version — the body of `POST entries` / `PUT entries/:id/draft`. */
export interface ContentDraftText {
  readonly titleEn: string;
  readonly titleFa: string;
  readonly bodyEn: string;
  readonly bodyFa: string;
  readonly sortOrder: number;
}

export interface ContentVersion extends ContentDraftText {
  readonly version: number;
  readonly status: ContentVersionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly publishedAt: string | null;
}

/** `GET /admin/content/entries` item. */
export interface ContentEntrySummary {
  readonly id: string;
  readonly kind: ContentEntryKind;
  readonly slug: string;
  /** The version customers see, or `null` (never published / unpublished). */
  readonly publishedVersion: number | null;
  readonly draftVersion: number | null;
  readonly titleEn: string;
  readonly titleFa: string;
  readonly sortOrder: number;
  readonly updatedAt: string;
}

/** `GET /admin/content/entries/:id` — every version's full text, newest first. */
export interface ContentEntry {
  readonly id: string;
  readonly kind: ContentEntryKind;
  readonly slug: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly publishedVersion: number | null;
  readonly draftVersion: number | null;
  readonly versions: readonly ContentVersion[];
}

/** Every content write answers this; `changed: false` = the request key was already used. */
export interface ContentWriteResult {
  readonly changed: boolean;
  readonly entry: ContentEntry;
}

// ── Support tickets (P10-11 part 1, ADR-0098) ───────────────────────────────────────────────

export type SupportTicketStatus = 'open' | 'pending' | 'resolved' | 'closed';
export type SupportTicketCategory = 'account' | 'billing' | 'bug' | 'feature' | 'other';

/** A queue row of `GET /admin/support/tickets`; `email` is masked without `users.email.read`. */
export interface SupportTicketSummary {
  readonly id: string;
  readonly category: SupportTicketCategory;
  readonly subject: string;
  readonly status: SupportTicketStatus;
  readonly userId: string;
  readonly email: string;
  readonly emailMasked: boolean;
  readonly assignedAdminId: string | null;
  readonly assignedToMe: boolean;
  readonly createdAt: string;
  readonly lastMessageAt: string;
}

export interface SupportTicketMessage {
  readonly id: string;
  readonly author: 'user' | 'admin';
  readonly authorAdminId: string | null;
  readonly mine: boolean;
  readonly body: string;
  readonly createdAt: string;
}

/** `GET /admin/support/tickets/:id` — the thread, oldest first. */
export interface SupportTicket extends SupportTicketSummary {
  readonly messages: readonly SupportTicketMessage[];
}

export interface SupportTicketList {
  readonly items: readonly SupportTicketSummary[];
  readonly nextCursor: string | null;
}

/** Every support write answers this; `changed: false` = replayed key or already in that state. */
export interface SupportWriteResult {
  readonly changed: boolean;
  readonly ticket: SupportTicket;
}

// --- Security monitoring (P10-13 part 1, ADR-0099) ------------------------------------------------

/** Every event type the security view shows (admin from the audit log, then customer signals). */
export const SECURITY_EVENT_TYPES = [
  'admin_sign_in_failed',
  'admin_lockout',
  'admin_mfa_failed',
  'admin_passkey_clone_suspected',
  'admin_access_denied',
  'admin_role_changed',
  'admin_disabled',
  'admin_enabled',
  'admin_management_refused',
  'customer_sign_in_failed',
  'customer_sign_in_lockout',
  'customer_sign_in_locked',
  'customer_suspended_sign_in',
  'rate_limited',
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export interface SecurityFlag {
  readonly type: SecurityEventType;
  readonly count: number;
  readonly threshold: number;
  readonly windowMinutes: number;
}

/** `GET /admin/security/overview`. */
export interface SecurityOverview {
  readonly generatedAt: string;
  readonly retentionDays: number;
  readonly counts: {
    readonly last15m: Readonly<Record<SecurityEventType, number>>;
    readonly last24h: Readonly<Record<SecurityEventType, number>>;
    readonly last7d: Readonly<Record<SecurityEventType, number>>;
  };
  readonly flags: readonly SecurityFlag[];
  readonly signalDelaySeconds: number;
}

/** One item of `GET /admin/security/events`: identifiers only. */
export type SecurityEventItem =
  | {
      readonly source: 'admin';
      readonly id: string;
      readonly type: SecurityEventType;
      readonly occurredAt: string;
      readonly count: 1;
      readonly ipPrefix: string | null;
      readonly auditEventId: string;
      readonly auditSeq: string;
      readonly actorAdminId: string | null;
      readonly targetAdminId: string | null;
      readonly reason: string | null;
      readonly purpose: string | null;
    }
  | {
      readonly source: 'customer';
      readonly id: string;
      readonly type: SecurityEventType;
      readonly occurredAt: string;
      readonly firstSeenAt: string;
      readonly count: number;
      readonly ipPrefix: string | null;
      readonly detail: string | null;
    };

export interface SecurityEvents {
  readonly hours: number;
  readonly retentionDays: number;
  readonly items: readonly SecurityEventItem[];
}

/** `GET /admin/security/audit-chain`. */
export interface AuditChainStatus {
  readonly verifiedAt: string;
  readonly intact: boolean;
  readonly firstBrokenSeq: string | null;
  readonly records: number;
  readonly headSeq: string | null;
  readonly headHash: string | null;
}
