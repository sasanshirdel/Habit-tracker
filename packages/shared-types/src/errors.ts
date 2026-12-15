/**
 * Error envelope returned by every failing API request (ARCHITECTURE §5). `code` is stable and
 * machine-readable; the client localises it — the API never sends prose meant for display.
 * Enforced globally by the API exception filter from backlog P1-05; declared here so web and
 * api share one definition.
 */
export interface ApiErrorBody {
  error: {
    /** Stable, upper snake case, e.g. `VALIDATION_FAILED`. */
    code: string;
    /** Developer-facing summary (English); never shown to end users as-is. */
    message: string;
    /** Optional structured details, e.g. field-level validation issues. */
    details?: unknown;
    /** Correlates with server logs (`x-request-id`). */
    requestId: string;
  };
}

/**
 * Stable error codes the API emits (backlog P1-05), as a runtime list so the API's OpenAPI schema
 * and the web app's localized messages are checked against the same values (P1-12). Clients
 * switch on these and localise them; adding a code is backwards compatible, renaming or removing
 * one is a breaking change.
 */
export const API_ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'INVALID_CURSOR',
  'MALFORMED_REQUEST_BODY',
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'INVALID_TOKEN',
  'REAUTHENTICATION_FAILED',
  'FORBIDDEN',
  'CSRF_FAILED',
  'EMAIL_NOT_VERIFIED',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'CONFLICT',
  'HABIT_ARCHIVED',
  'DATE_IN_FUTURE',
  'DATE_NOT_TRACKED',
  'SKIP_NOT_ALLOWED',
  'VERSION_CONFLICT',
  'IDEMPOTENCY_KEY_REUSED',
  'CATEGORY_NOT_EMPTY',
  'CATEGORY_NAME_TAKEN',
  'ORDER_MISMATCH',
  'HABIT_DATES_CONFLICT',
  'GOAL_ARCHIVED',
  'GOAL_NOT_MEASURABLE',
  'PROGRESS_ENTRY_REPLACED',
  'TASK_ARCHIVED',
  'TAG_NAME_TAKEN',
  'SUGGESTION_CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'NOT_READY',
  'SERVICE_UNAVAILABLE',
  'QUEUE_UNAVAILABLE',
  // P7-02 (ADR-0062): AI usage limits and availability.
  'AI_RATE_LIMITED',
  'AI_QUOTA_EXCEEDED',
  'AI_BUDGET_EXHAUSTED',
  'AI_UNAVAILABLE',
  'AI_CONTENT_BLOCKED',
  // P7-03 (ADR-0063): the user has not opted in to the AI coach.
  'AI_DISABLED',
  // P7-06 (ADR-0066): the AI's structured answer could not be used.
  'AI_INVALID_OUTPUT',
  // P9-02 (ADR-0075): the user's plan does not include a feature, or a count limit is reached.
  'ENTITLEMENT_REQUIRED',
  'ENTITLEMENT_LIMIT',
  // P9-09 (ADR-0081): one answer for every coupon that cannot be used (unknown, expired,
  // inactive, used up, not for this plan…), so the API never reveals whether a code exists.
  'COUPON_INVALID',
  // P9-08 (ADR-0082): checkout. Refused for the current subscription (`details.reason`), another
  // checkout of the user is still open, the price is not on sale, no provider takes the
  // currency, or the provider failed (nothing charged).
  'CHECKOUT_NOT_ALLOWED',
  'CHECKOUT_IN_PROGRESS',
  'PRICE_NOT_OFFERED',
  'PAYMENT_UNAVAILABLE',
  'PAYMENT_PROVIDER_ERROR',
  // P10-01 (ADR-0083): an admin session that has not completed multi-factor authentication
  // reached an admin route that needs it (every admin route except sign-in, sign-out, the session
  // read and — with P10-03 — the MFA steps).
  'ADMIN_MFA_REQUIRED',
  // P10-03 (ADR-0084): admin MFA. One answer for every failed code (wrong, malformed, replayed,
  // spent recovery code, nothing enrolled); enrolling a factor that is already enrolled; removing
  // the last second factor (never allowed); an action that needs an enrolled factor first.
  'ADMIN_MFA_INVALID_CODE',
  'ADMIN_MFA_ALREADY_ENROLLED',
  'ADMIN_MFA_LAST_FACTOR',
  'ADMIN_MFA_ENROLMENT_REQUIRED',
  // P10-02 (ADR-0085): admin enrolment with the operator CLI's single-use token. One answer for an
  // unknown, malformed, expired or spent token and for an identity that is no longer pending.
  'ADMIN_ENROLMENT_INVALID_TOKEN',
  // P10-04 (ADR-0086): admin RBAC and step-up. The admin's role lacks the route's permission (or
  // the route declares none — deny by default); a sensitive action needs a fresh second-factor
  // verification (`POST /admin/auth/step-up`); an admin-management change would grant or touch a
  // role at or above the actor's own (or grant `owner`); it would leave no active Owner; the
  // address already belongs to an admin; the identity is not in a state that allows the change.
  'ADMIN_PERMISSION_DENIED',
  'ADMIN_STEP_UP_REQUIRED',
  'ADMIN_ROLE_ESCALATION',
  'ADMIN_LAST_OWNER',
  'ADMIN_EMAIL_IN_USE',
  'ADMIN_STATE_CONFLICT',
  // P10-03 passkeys (ADR-0088): an authentication options request for an identity with no
  // passkey; a registration response that does not verify (wrong origin/RP, user verification
  // missing, replayed or expired challenge, malformed attestation); the Owner-passkey policy
  // (off by default, decision #78) refuses another factor for an Owner who has a passkey.
  'ADMIN_PASSKEY_NOT_ENROLLED',
  'ADMIN_PASSKEY_REGISTRATION_FAILED',
  'ADMIN_PASSKEY_REQUIRED',
  // P10-12 (ADR-0091): an optional module is switched off (`details.module`; user data is kept);
  // the service is in maintenance (`details.message`, `details.retryAfterSeconds`, `Retry-After`);
  // an admin tried to switch off a core module (habits, check-ins, reminders, account).
  'FEATURE_UNAVAILABLE',
  'MAINTENANCE',
  'SYSTEM_MODULE_LOCKED',
  // P10-08 part 1 (ADR-0092): a manual plan grant / revoke the account's state refuses
  // (`details.reason`: `already_subscribed`, `no_subscription`, `not_admin_granted`,
  // `provider_subscription_live`, …); a plan that cannot be granted (unknown, unpublished, free).
  'ADMIN_PLAN_CHANGE_REFUSED',
  'PLAN_NOT_GRANTABLE',
  // P10-07 part 1 (ADR-0094): sign-in with the right password to an account an administrator
  // suspended (403; never for a wrong password or an unknown address).
  'ACCOUNT_SUSPENDED',
  // P10-08 part 2 (ADR-0095): a plan draft / publish / discard the catalogue's state refuses
  // (`details.reason`: `draft_exists`, `not_draft`, `plan_not_found`, `invalid_price`, …); a coupon
  // create / deactivate refused (`details.reason`: `code_taken`, `invalid_input`, …).
  'ADMIN_PLAN_EDIT_REFUSED',
  'ADMIN_COUPON_REFUSED',
  // P9-10 part 2 (ADR-0102): an admin refund refused (`details.reason`: `provider_not_supported`
  // for Zarinpal, `exceeds_refundable`, `not_refundable`, `request_key_reused`, …).
  'ADMIN_REFUND_REFUSED',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** Whether `value` is one of the API's error codes. */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && (API_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Default code for an HTTP status when a response carries no error code: Nest's built-in
 * exceptions on the API, and envelope-less responses (a proxy's 429/502) in the web client.
 */
export function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 405:
      return 'METHOD_NOT_ALLOWED';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    case 422:
      return 'VALIDATION_FAILED';
    case 429:
      return 'RATE_LIMITED';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
  }
}

/** One field-level problem in a `VALIDATION_FAILED` error. Never contains the rejected value. */
export interface ValidationIssue {
  /** Where the problem is: `body`, `query` or `params`, then the dotted path, e.g. `body.name`. */
  field: string;
  /** Machine-readable reason (zod issue code), e.g. `too_small`, `invalid_type`, `unrecognized_keys`. */
  code: string;
  /** Developer-facing explanation (English); clients localise by `code`. */
  message: string;
}

/** `details` of a `RATE_LIMITED` (429) error; the `Retry-After` header carries the same value. */
export interface RateLimitErrorDetails {
  /** Seconds until the request may be retried. */
  retryAfterSeconds: number;
  /** Name(s) of the exceeded policy class, comma-separated, e.g. `auth`. */
  policy: string;
}

/** `details` of a `VALIDATION_FAILED` error. */
export interface ValidationErrorDetails {
  issues: ValidationIssue[];
}
