/**
 * The reviewed decisions of the endpoint-by-endpoint authorization review (backlog P10-13 part 2,
 * ADR-0086, ADR-0019). Everything not listed here follows the default, which the review test
 * (`authz-review.e2e.test.ts`) asserts from Nest's routing metadata:
 *
 * - a customer / platform route needs a customer session (global AuthGuard);
 * - an admin route needs an MFA-complete admin session and declares a catalogue permission;
 * - an admin route that changes state with a catalogue permission needs a fresh step-up;
 * - a customer route with a resource id answers 404 to another account (probed by
 *   `authz-review.int.test.ts`).
 *
 * A route that departs from a default must be listed with its reason. A new route that does not
 * fit fails the review test until it is listed here — together with a security review — and the
 * generated report `docs/security/authz-review.md` changes with it.
 */

/** How a route reachable without a session is protected instead. */
export type PublicCredential =
  | 'none' // no credential: read-only and harmless, or creates a credential (sign-in, sign-up)
  | 'emailed-token' // a single-use / signed token sent by e-mail is the credential
  | 'signature' // the provider's HMAC signature over the raw body is the credential
  | 'server-verify' // the input is untrusted; the server verifies with the provider
  | 'own-session'; // acts only on the caller's own (optional) session

export interface PublicRouteReview {
  credential: PublicCredential;
  reason: string;
}

/**
 * Customer / platform routes reachable without a customer session (ADR-0019). Must equal the
 * `@Public()` routes the app registers (route-guards pins the same set).
 */
export const PUBLIC_CUSTOMER_ROUTES: Record<string, PublicRouteReview> = {
  'GET /health': { credential: 'none', reason: 'liveness probe; no data (ADR-0010)' },
  'GET /health/ready': { credential: 'none', reason: 'readiness probe; up/down only (ADR-0010)' },
  'GET /system/status': {
    credential: 'none',
    reason: 'module availability + maintenance flag the web app needs before sign-in (ADR-0091)',
  },
  'POST /auth/register': {
    credential: 'none',
    reason: 'sign-up; identical 202 for every address (ADR-0018)',
  },
  'POST /auth/login': {
    credential: 'none',
    reason: 'sign-in; per-address lockout on top of the `auth` class (ADR-0018)',
  },
  'POST /auth/logout': {
    credential: 'own-session',
    reason: 'ends only the caller’s own session, if any; origin-checked (ADR-0019)',
  },
  'POST /auth/verification/confirm': {
    credential: 'emailed-token',
    reason: 'e-mail verification link (ADR-0021)',
  },
  'POST /auth/password-reset/request': {
    credential: 'none',
    reason: 'identical 202 for every address, per-address limit (ADR-0022)',
  },
  'POST /auth/password-reset/confirm': {
    credential: 'emailed-token',
    reason: 'password reset link (ADR-0022)',
  },
  'POST /auth/account-restore': {
    credential: 'emailed-token',
    reason: 'a deleted account has no session; restore link (ADR-0025)',
  },
  'GET /notifications/unsubscribe': {
    credential: 'emailed-token',
    reason: 'signed one-click unsubscribe token; turns one e-mail category off (ADR-0072)',
  },
  'POST /notifications/unsubscribe': {
    credential: 'emailed-token',
    reason: 'RFC 8058 one-click unsubscribe; signed token (ADR-0072)',
  },
  'POST /billing/webhooks/:provider': {
    credential: 'signature',
    reason:
      'provider webhook; HMAC over the raw body, 300 s window, 404 unless configured (ADR-0078)',
  },
  'GET /billing/callback/:provider': {
    credential: 'server-verify',
    reason: 'redirect-gateway return; query never trusted, server-side verify (ADR-0079)',
  },
};

/** Routes that may skip rate limiting entirely (`@SkipRateLimit()`): infrastructure probes only. */
export const RATE_LIMIT_EXEMPT_ROUTES: Record<string, string> = {
  'GET /health': 'polled by the orchestrator (ADR-0011)',
  'GET /health/ready': 'polled by the orchestrator (ADR-0011)',
};

/**
 * Admin routes below the MFA level (ADR-0083–0085): they can declare no permission (it would never
 * be enforced there). Must equal the app's `@AdminPublic()` / `@AdminBeforeMfa()` routes.
 */
export const ADMIN_BELOW_MFA_ROUTES: Record<string, string> = {
  'POST /admin/auth/login': 'admin sign-in; `admin-auth` class + per-address lockout (ADR-0083)',
  'POST /admin/auth/logout': 'ends only the caller’s own admin session (ADR-0083)',
  'GET /admin/auth/session': 'reads the caller’s own session; no permissions before MFA (ADR-0086)',
  'POST /admin/enrolment/start':
    'the CLI’s single-use enrolment token is the credential (ADR-0085)',
  'POST /admin/enrolment/complete':
    'the CLI’s single-use enrolment token is the credential (ADR-0085)',
  'GET /admin/mfa': 'the password-only session’s own MFA state (ADR-0084)',
  'POST /admin/mfa/totp/enrolment':
    'MFA step; refused once a factor is confirmed (service check, ADR-0084)',
  'POST /admin/mfa/totp/enrolment/confirm': 'MFA step (ADR-0084)',
  'POST /admin/mfa/verify': 'MFA step; per-admin lockout (ADR-0084)',
  'POST /admin/mfa/passkeys/registration/options':
    'MFA step; needs step-up once a factor exists (service check, ADR-0088)',
  'POST /admin/mfa/passkeys/registration/verify': 'MFA step (ADR-0088)',
  'POST /admin/mfa/passkeys/authentication/options': 'MFA step (ADR-0088)',
};

/** MFA-level admin routes about the signed-in admin's own account (`@AdminSelfService()`). */
export const ADMIN_SELF_SERVICE_ROUTES: Record<string, string> = {
  'POST /admin/auth/step-up': 'the step-up itself; TOTP, `admin-mfa` class, lockout (ADR-0086)',
  'GET /admin/mfa/passkeys': 'own passkeys (ADR-0088)',
  'DELETE /admin/mfa/passkeys/:id': 'own passkey; step-up (ADR-0088)',
  'POST /admin/mfa/recovery-codes': 'own recovery codes; step-up (ADR-0084, ADR-0086)',
  'DELETE /admin/mfa/totp': 'own TOTP factor; step-up (ADR-0084, ADR-0086)',
};

/**
 * MFA-level admin writes that do **not** need a fresh step-up, with the decision behind it. Every
 * other admin write must (deny by default: a new write without step-up fails the review test).
 */
export const ADMIN_WRITES_WITHOUT_STEP_UP: Record<string, string> = {
  'POST /admin/auth/step-up': 'it is the step-up',
  'POST /admin/content/entries': 'help content drafts; reversible, audited (ADR-0097)',
  'PUT /admin/content/entries/:entryId/draft':
    'help content drafts; reversible, audited (ADR-0097)',
  'POST /admin/content/entries/:entryId/draft/discard':
    'help content drafts; reversible, audited (ADR-0097)',
  'POST /admin/content/entries/:entryId/publish':
    'versioned publish with rollback, audited (ADR-0097)',
  'POST /admin/content/entries/:entryId/rollback':
    'versioned publish with rollback, audited (ADR-0097)',
  'POST /admin/content/entries/:entryId/unpublish':
    'versioned publish with rollback, audited (ADR-0097)',
  'POST /admin/support/tickets/:ticketId/reply': 'routine support work, audited (ADR-0098)',
  'POST /admin/support/tickets/:ticketId/status': 'routine support work, audited (ADR-0098)',
  'POST /admin/support/tickets/:ticketId/assign': 'routine support work, audited (ADR-0098)',
};

/**
 * Catalogue permissions no route declares (ADR-0086: a permission no route declares grants
 * nothing), with why it is still in the catalogue.
 */
export const PERMISSIONS_WITHOUT_ROUTE: Record<string, string> = {
  'users.email.read':
    'checked inside services (unmasked e-mail in user and ticket views, ADR-0094, ADR-0098)',
  'users.support_access': 'reserved for purpose-bound support access (P10-07 part 2, not built)',
  'system.security.write': 'reserved for security settings (owner-only; no route yet)',
};

/**
 * Permissions a service checks **in addition** to the route's declaration (so the behavioural
 * matrix expects a refusal when the role lacks either).
 */
export const ADMIN_ALSO_NEEDS: Record<string, string> = {
  'GET /admin/ai/users/:userId/usage': 'users.read',
};

/** How another account's access to a customer route with a path parameter is covered. */
export type IdorCoverage =
  /** Probed by `authz-review.int.test.ts` with the real id of another account's resource. */
  | { kind: 'probed' }
  /** Covered by an existing integration test file, which must mention the route's path. */
  | { kind: 'test'; file: string }
  /** The parameter is not an owned resource. */
  | { kind: 'not-owned'; reason: string };

const probed: IdorCoverage = { kind: 'probed' };
const test = (file: string): IdorCoverage => ({ kind: 'test', file });

/** Every customer route with a path parameter and how cross-account access is covered. */
export const IDOR_COVERAGE: Record<string, IdorCoverage> = {
  // Habits, check-ins, notes, categories.
  'GET /habits/:habitId': probed,
  'PATCH /habits/:habitId': probed,
  'DELETE /habits/:habitId': probed,
  'GET /habits/:habitId/activity': probed,
  'GET /habits/:habitId/metrics': probed,
  'GET /habits/:habitId/statuses': probed,
  'GET /habits/:habitId/notes': probed,
  'POST /habits/:habitId/notes': probed,
  'PATCH /habits/:habitId/notes/:noteId': probed,
  'DELETE /habits/:habitId/notes/:noteId': probed,
  'POST /habits/:habitId/archive': probed,
  'POST /habits/:habitId/restore': probed,
  'POST /habits/:habitId/undelete': probed,
  'POST /habits/:habitId/check-ins': probed,
  'POST /habits/:habitId/schedule-changes': probed,
  'PATCH /habit-categories/:categoryId': probed,
  'DELETE /habit-categories/:categoryId': probed,
  // Journal.
  'GET /journal/entries/:entryId': probed,
  'PATCH /journal/entries/:entryId': probed,
  'DELETE /journal/entries/:entryId': probed,
  'PATCH /journal/tags/:tagId': probed,
  'DELETE /journal/tags/:tagId': probed,
  // Support tickets.
  'GET /support/tickets/:ticketId': probed,
  'POST /support/tickets/:ticketId/messages': probed,
  // Billing.
  'GET /billing/payments/:id': probed,
  'POST /billing/webhooks/:provider': {
    kind: 'not-owned',
    reason: 'provider name (configured adapters only), no user resource',
  },
  'GET /billing/callback/:provider': {
    kind: 'not-owned',
    reason: 'provider name; the payment is found by the provider reference and verified',
  },
  // Goals and milestones.
  'GET /goals/:goalId': probed,
  'PATCH /goals/:goalId': probed,
  'DELETE /goals/:goalId': probed,
  'GET /goals/:goalId/links': probed,
  'GET /goals/:goalId/progress': probed,
  'POST /goals/:goalId/archive': probed,
  'POST /goals/:goalId/restore': probed,
  'POST /goals/:goalId/undelete': probed,
  'POST /goals/:goalId/milestones': probed,
  'POST /goals/:goalId/progress-entries': probed,
  'PUT /goals/:goalId/milestones/order': probed,
  'PATCH /goals/:goalId/milestones/:milestoneId': probed,
  'DELETE /goals/:goalId/milestones/:milestoneId': probed,
  // Tasks, checklist, tags.
  'GET /tasks/:taskId': probed,
  'PATCH /tasks/:taskId': probed,
  'DELETE /tasks/:taskId': probed,
  'POST /tasks/:taskId/archive': probed,
  'POST /tasks/:taskId/restore': probed,
  'POST /tasks/:taskId/undelete': probed,
  'POST /tasks/:taskId/checklist': probed,
  'PUT /tasks/:taskId/checklist/order': probed,
  'PATCH /tasks/:taskId/checklist/:itemId': probed,
  'DELETE /tasks/:taskId/checklist/:itemId': probed,
  'PATCH /task-tags/:tagId': probed,
  'DELETE /task-tags/:tagId': probed,
  // Captures.
  'GET /captures/:captureId': probed,
  'PATCH /captures/:captureId': probed,
  'DELETE /captures/:captureId': probed,
  'POST /captures/:captureId/convert': probed,
  'POST /captures/:captureId/discard': probed,
  'POST /captures/:captureId/restore': probed,
  // Planner, wellbeing, focus.
  'PATCH /planner/blocks/:blockId': probed,
  'DELETE /planner/blocks/:blockId': probed,
  'PATCH /wellbeing/records/:recordId': probed,
  'DELETE /wellbeing/records/:recordId': probed,
  'POST /focus/sessions/:sessionId/pause': probed,
  'POST /focus/sessions/:sessionId/resume': probed,
  'POST /focus/sessions/:sessionId/extend': probed,
  'POST /focus/sessions/:sessionId/complete': probed,
  'POST /focus/sessions/:sessionId/abandon': probed,
  // Covered by the feature's own integration test (another account → 404).
  'DELETE /account/sessions/:id': test('account.int.test.ts'),
  'GET /ai/conversations/:conversationId': test('ai-coach.int.test.ts'),
  'PATCH /ai/conversations/:conversationId': test('ai-coach.int.test.ts'),
  'DELETE /ai/conversations/:conversationId': test('ai-coach.int.test.ts'),
  'POST /ai/conversations/:conversationId/messages': test('ai-coach.int.test.ts'),
  'POST /ai/goals/:goalId/breakdown': test('ai-planning.int.test.ts'),
  'GET /ai/plan-drafts/:draftId': test('ai-planning.int.test.ts'),
  'POST /ai/plan-drafts/:draftId/apply': test('ai-planning.int.test.ts'),
  'POST /ai/plan-drafts/:draftId/discard': test('ai-planning.int.test.ts'),
  'POST /ai/tool-actions/:actionId/confirm': test('ai-tools.int.test.ts'),
  'POST /ai/tool-actions/:actionId/reject': test('ai-tools.int.test.ts'),
  'GET /experiments/:experimentId': test('experiments.int.test.ts'),
  'PATCH /experiments/:experimentId': test('experiments.int.test.ts'),
  'POST /experiments/:experimentId/cancel': test('experiments.int.test.ts'),
  'POST /experiments/:experimentId/evaluate': test('experiments.int.test.ts'),
  'POST /notifications/:notificationId/read': test('notifications.int.test.ts'),
  'DELETE /notifications/:notificationId': test('notifications.int.test.ts'),
  'DELETE /push/subscriptions/:subscriptionId': test('push.int.test.ts'),
  'POST /recommendations/:recommendationId/transition': test('recommendations.int.test.ts'),
  'GET /reviews/:reviewId': test('reviews.int.test.ts'),
  'DELETE /reviews/:reviewId': test('reviews.int.test.ts'),
  'POST /reviews/:reviewId/complete': test('reviews.int.test.ts'),
  'GET /reviews/generated/:generatedReviewId': test('generated-reviews.int.test.ts'),
};
