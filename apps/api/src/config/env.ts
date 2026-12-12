import {
  aiEnvShape,
  AiConfigError,
  aiUsageEnvShape,
  AiUsageConfigError,
  resolveAiConfig,
  resolveAiUsagePolicy,
} from '@habit/ai';
import { paymentsEnvShape, PaymentsConfigError, resolvePaymentsConfig } from '@habit/payments';
import { z } from 'zod';
import { logEnvSchema } from '../common/logging/log-settings.js';
import { SAFE_MESSAGE } from '../common/logging/redact.js';
import { adminMfaEnvShape } from './admin-mfa-env.js';
import { emailNotificationsEnvShape } from './email-notifications-env.js';
import { pushEnvProblems, pushEnvShape } from './push-env.js';

/**
 * Environment schemas. Each process refuses to start when its configuration is invalid
 * (fail fast, never fall back to insecure defaults). Secret values are never echoed in
 * validation errors — only variable names and the problem.
 *
 * - `baseEnvSchema`: what every process built from this codebase needs (API and worker).
 * - `envSchema`: the HTTP API (`apps/api`).
 * - `workerEnvSchema`: the background worker (`apps/worker`, backlog P1-03).
 */
export const baseEnvSchema = logEnvSchema.extend({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Required: the API cannot serve data without PostgreSQL (backlog P1-01). No default, so a
  // missing value fails fast instead of silently pointing at some local database.
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  // Required since P1-03: queues (BullMQ) need Redis. Same fail-fast rule as DATABASE_URL.
  // `rediss://` enables TLS for managed Redis.
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  // Namespace for every BullMQ key (`<prefix>:<queue>:…`), so queues can share a Redis with
  // other data and integration tests can isolate a run. Letters, digits, `:`, `_`, `-`; no
  // leading/trailing `:` (BullMQ adds the separator).
  QUEUE_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)*$/, 'letters, digits, "_", "-" separated by ":"')
    .max(64)
    .default('habit:q'),
  // AI provider settings (backlog P7-01, ADR-0061): AI_PROVIDER (none|fake; default none in
  // production, fake otherwise), AI_MODEL, AI_TIMEOUT_MS, AI_MAX_RETRIES,
  // AI_REPAIR_INVALID_OUTPUT, AI_API_KEY (server-side only, wrapped so it never serialises). No
  // real provider exists until the owner chooses one (ROADMAP #51).
  ...aiEnvShape,
  // AI usage limits and cost controls (backlog P7-02, ADR-0062): AI_QUOTA_DAILY_REQUESTS,
  // AI_QUOTA_DAILY_TOKENS, AI_QUOTA_MONTHLY_REQUESTS, AI_QUOTA_MONTHLY_TOKENS (per user, in the
  // user's local day and calendar month), AI_RATE_LIMIT_PER_MINUTE (per user, Redis),
  // AI_RESERVE_TOKENS, AI_BUDGET_MONTHLY_MICROS (global cap; 0 = kill switch), AI_COST_CURRENCY,
  // AI_PRICE_INPUT_MICROS_PER_MTOK + AI_PRICE_OUTPUT_MICROS_PER_MTOK (price override).
  ...aiUsageEnvShape,
  // Web Push (backlog P8-05, ADR-0071): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (server-side only,
  // wrapped so it never serialises), VAPID_SUBJECT — all three or none (none = push unavailable);
  // PUSH_TEST_ENDPOINT_ORIGIN (NODE_ENV=test only: a local fake push service).
  ...pushEnvShape,
  // Email notifications (backlog P8-06, ADR-0072): EMAIL_NOTIFICATIONS_SECRET signs unsubscribe
  // links (server-side only, wrapped so it never serialises). Unset = email channel unavailable.
  ...emailNotificationsEnvShape,
  // Payments (backlog P9-04, ADR-0077): PAYMENTS_PROVIDER (none|fake|zarinpal; default none
  // everywhere), PAYMENTS_PROVIDER_IRR / PAYMENTS_PROVIDER_USD (per-currency routing override).
  // `fake` is refused unless NODE_ENV is development or test. Zarinpal (P9-05, ADR-0079):
  // PAYMENTS_ZARINPAL_MERCHANT_ID (required, never logged), PAYMENTS_ZARINPAL_MODE (sandbox
  // default; production refuses to boot without PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true),
  // PAYMENTS_ZARINPAL_CURRENCY (IRR|IRT), PAYMENTS_ZARINPAL_TIMEOUT_MS. Stripe (P9-06, ADR-0080):
  // PAYMENTS_STRIPE_SECRET_KEY (sk_test_ in test mode; never logged or echoed),
  // PAYMENTS_STRIPE_WEBHOOK_SECRET (whsec_, comma-separated while rotating),
  // PAYMENTS_STRIPE_PRICE_PRO_MONTHLY / _YEARLY, PAYMENTS_STRIPE_MODE (test default; live or a
  // live key refuses to boot without PAYMENTS_STRIPE_PRODUCTION_APPROVED=true),
  // PAYMENTS_STRIPE_TIMEOUT_MS.
  ...paymentsEnvShape,
});

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Origin of the web app: https, or http on a loopback host; origin only (no path). */
const webAppUrlSchema = z
  .url({ protocol: /^https?$/ })
  .default('http://localhost:3000')
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname);
  }, 'must be an https URL (http only on localhost/127.0.0.1)')
  .refine((value) => {
    const url = new URL(value);
    return url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  }, 'must be an origin only (no path, query, fragment or credentials)')
  .transform((value) => new URL(value).origin);

/** Public origin of the API: https, or http on loopback; origin only (P8-06, P9-08). */
const apiPublicUrlSchema = z
  .url({ protocol: /^https?$/ })
  .default('http://localhost:4000')
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname);
  }, 'must be an https URL (http only on localhost/127.0.0.1)')
  .refine((value) => {
    const url = new URL(value);
    return url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  }, 'must be an origin only (no path, query, fragment or credentials)')
  .transform((value) => new URL(value).origin);

export const envSchema = baseEnvSchema.extend({
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  // Rate limiting (backlog P1-08, ADR-0011). Counters live in Redis under this namespace.
  // `RATE_LIMIT_ENABLED=false` switches the limiter off entirely — local load tests only; never
  // in staging/production.
  RATE_LIMIT_ENABLED: z.stringbool().default(true),
  RATE_LIMIT_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)*$/, 'letters, digits, "_", "-" separated by ":"')
    .max(64)
    .default('habit:rl'),
  // Module switches and maintenance mode (backlog P10-12, ADR-0091): the cached system status
  // (stored switches + maintenance state, ≤ 15 s TTL, deleted on every change) lives in Redis
  // under this namespace, shared by every API instance.
  SYSTEM_CACHE_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)*$/, 'letters, digits, "_", "-" separated by ":"')
    .max(64)
    .default('habit:sys'),
  // Number of reverse proxies in front of the API whose `X-Forwarded-For` entry is trusted for
  // the client address (Express `trust proxy`). 0 (default) trusts none: the socket address is
  // the client. Set it to the real hop count behind a load balancer, or every client shares the
  // proxy's address — and its rate limit; never higher, or clients can spoof their address.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  // OpenAPI document at `/api/docs/openapi.json` (backlog P1-06, ADR-0012). Unset: served unless
  // NODE_ENV=production. Production (and staging, which runs with NODE_ENV=production) serves it
  // only with an explicit `API_DOCS_ENABLED=true` — a deliberate choice that is logged as a warning.
  API_DOCS_ENABLED: z.stringbool().optional(),
  // Origin of the web app (same rules as the worker's WEB_APP_URL). Since P9-05 (ADR-0079) the
  // API redirects the browser there after a payment provider's return callback
  // (`GET /billing/callback/:provider` → `<origin>/settings/billing?payment=<outcome>`, P9-08).
  WEB_APP_URL: webAppUrlSchema,
  // Public origin of the API (P9-08, ADR-0082): the checkout gives payment providers
  // `<origin>/api/v1/billing/callback/<provider>` as the return URL. Same rules as for the
  // worker's unsubscribe links (https, or http on loopback; origin only).
  API_PUBLIC_URL: apiPublicUrlSchema,
  // Admin MFA (P10-03, ADR-0084): ADMIN_MFA_ENCRYPTION_KEY (base64 of 32 bytes, server-side only,
  // wrapped so it never serialises) encrypts admin TOTP secrets. Unset = TOTP unavailable.
  // Passkeys (ADR-0088): ADMIN_WEBAUTHN_RP_ID (+ RP_NAME), bound to ADMIN_CORS_ORIGINS; unset =
  // passkeys unavailable. ADMIN_OWNER_PASSKEY_REQUIRED (default false, decision #78).
  ...adminMfaEnvShape,
  // Administrative identity (P10-01, ADR-0083). Origins of the admin app (`apps/admin`, its own
  // origin — P10-06): the CORS allow-list **and** CSRF trust list of `/api/v1/admin/*` only. Must
  // not share an origin with CORS_ORIGINS (checked at start-up), so the customer web app can never
  // call the admin API from a browser and the admin app never the customer API. Empty (default):
  // no browser origin may call the admin API.
  ADMIN_CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  // Admin session lifetimes (ADR-0083): ends after this many minutes without a request (idle) and
  // this many minutes after sign-in at the latest (absolute). Short by design; the bounds are
  // enforced here and the 12-hour ceiling also by a database CHECK. Idle ≤ absolute.
  ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(60).default(15),
  ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: z.coerce.number().int().min(30).max(720).default(480),
  // Admin step-up (P10-04, ADR-0086): sensitive admin permissions need a second-factor
  // verification (MFA at sign-in or POST /admin/auth/step-up) at most this many minutes old.
  ADMIN_STEP_UP_MAX_AGE_MINUTES: z.coerce.number().int().min(1).max(15).default(5),
});

/** Cross-field rules of the admin settings (P10-01), reported by variable name only. */
export function adminEnvProblems(
  env: Pick<
    Env,
    | 'CORS_ORIGINS'
    | 'ADMIN_CORS_ORIGINS'
    | 'ADMIN_SESSION_IDLE_TIMEOUT_MINUTES'
    | 'ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES'
  > &
    Partial<Pick<Env, 'ADMIN_WEBAUTHN_RP_ID'>>,
): string[] {
  const problems: string[] = [];
  const customer = new Set(env.CORS_ORIGINS.map((o) => new URL(o).origin));
  if (env.ADMIN_CORS_ORIGINS.some((o) => customer.has(new URL(o).origin))) {
    problems.push('ADMIN_CORS_ORIGINS: must not contain an origin of CORS_ORIGINS');
  }
  if (env.ADMIN_SESSION_IDLE_TIMEOUT_MINUTES > env.ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES) {
    problems.push(
      'ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: must not exceed ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES',
    );
  }
  const rpId = env.ADMIN_WEBAUTHN_RP_ID;
  if (rpId !== undefined) {
    if (env.ADMIN_CORS_ORIGINS.length === 0) {
      problems.push(
        'ADMIN_WEBAUTHN_RP_ID: needs ADMIN_CORS_ORIGINS (the accepted passkey origins)',
      );
    }
    for (const origin of env.ADMIN_CORS_ORIGINS) {
      const url = new URL(origin);
      const host = url.hostname;
      if (host !== rpId && !host.endsWith(`.${rpId}`)) {
        problems.push(
          'ADMIN_CORS_ORIGINS: every origin must be on ADMIN_WEBAUTHN_RP_ID or below it',
        );
      }
      const local = host === 'localhost' || host.endsWith('.localhost');
      if (url.protocol !== 'https:' && !local) {
        problems.push('ADMIN_CORS_ORIGINS: passkeys need https origins (http only on localhost)');
      }
    }
  }
  return [...new Set(problems)];
}

/** Whether the API serves its OpenAPI document (see `API_DOCS_ENABLED`). */
export function apiDocsEnabled(env: Pick<Env, 'API_DOCS_ENABLED' | 'NODE_ENV'>): boolean {
  return env.API_DOCS_ENABLED ?? env.NODE_ENV !== 'production';
}

// "Name <local@domain>" or a bare "local@domain"; no line breaks (header injection), ≤ 254.
const MAIL_FROM = /^(?:[^\r\n<>"]{1,64} )?<?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.?[A-Za-z0-9-]*>?$/;

/**
 * Transactional email (backlog P2-04, ADR-0021) — read by the worker, which sends every email.
 * Only development/test transports exist; a real provider is an owner decision.
 */
export const mailEnvShape = {
  // `log` (default): nothing is delivered, one redacted line per message. `outbox`: each message
  // is written as a JSON file into MAIL_OUTBOX_DIR (local development and the browser suite only —
  // the files contain live single-use links).
  MAIL_TRANSPORT: z.enum(['log', 'outbox']).default('log'),
  MAIL_OUTBOX_DIR: z.string().min(1).max(4096).optional(),
  // Sender of every message. Placeholder domain until the product name/domain is decided
  // (ROADMAP "Outstanding decisions" #2).
  MAIL_FROM: z
    .string()
    .max(254)
    .regex(MAIL_FROM, 'an address, optionally with a display name: "Name <a@b.example>"')
    .default('Habit Tracker <no-reply@localhost>'),
  // Origin of the web app that emailed links point to (`<origin>/<locale>/auth/…`). Must be
  // https, except http on a loopback host for local development and tests.
  WEB_APP_URL: webAppUrlSchema,
  // Public origin of the API (P8-06, ADR-0072): the RFC 8058 one-click `List-Unsubscribe` URL in
  // notification emails is `<origin>/api/v1/notifications/unsubscribe?token=…`. Same rules as
  // WEB_APP_URL (https, or http on loopback; origin only).
  API_PUBLIC_URL: apiPublicUrlSchema,
};

export const mailEnvSchema = z.object(mailEnvShape);
export type MailEnv = z.infer<typeof mailEnvSchema>;

export const workerEnvSchema = baseEnvSchema
  .extend({
    // Jobs processed in parallel per queue by one worker process.
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
    // How long a shutdown waits for in-flight jobs before disconnecting. Keep it below the
    // orchestrator's termination grace period; jobs cut off are recovered as stalled and retried.
    WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(25_000),
    // Recurring jobs (ADR-0026): every worker replica registers the declared schedules (BullMQ job
    // schedulers, cron in UTC) in Redis at startup. `false` leaves Redis untouched — integration
    // tests, or a deployment that triggers the jobs some other way. Never off in production
    // without a replacement: the account purge and retention clean-up depend on it.
    JOB_SCHEDULES_ENABLED: z.stringbool().default(true),
    ...mailEnvShape,
  })
  .superRefine((env, ctx) => {
    if (env.MAIL_TRANSPORT === 'outbox' && !env.MAIL_OUTBOX_DIR) {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_OUTBOX_DIR'],
        message: 'required when MAIL_TRANSPORT=outbox',
      });
    }
  });

export type BaseEnv = z.infer<typeof baseEnvSchema>;
export type Env = z.infer<typeof envSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

/**
 * Startup configuration error. Its message lists variable names and problems only (never values),
 * so it is marked safe for logs (`SAFE_MESSAGE`) and stays readable in production logs.
 */
export class EnvValidationError extends Error {
  override readonly name = 'EnvValidationError';
  readonly [SAFE_MESSAGE] = true;
}

function validateWith<S extends z.ZodType>(schema: S, raw: Record<string, unknown>): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new EnvValidationError(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}

/**
 * Cross-field AI rules (`resolveAiConfig`: no fake provider in production), reported like any
 * other configuration problem — by name, never by value.
 */
function checkAi<T extends BaseEnv>(env: T): T {
  const push = pushEnvProblems(env);
  if (push.length > 0) {
    throw new EnvValidationError(
      `Invalid environment configuration:\n${push.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
  try {
    resolveAiConfig(env);
    resolveAiUsagePolicy(env);
    resolvePaymentsConfig(env);
  } catch (error) {
    if (error instanceof PaymentsConfigError) {
      throw new EnvValidationError(
        `Invalid environment configuration:\n  - PAYMENTS_PROVIDER: ${error.message}`,
      );
    }
    if (error instanceof AiConfigError) {
      throw new EnvValidationError(
        `Invalid environment configuration:\n  - AI_PROVIDER: ${error.message}`,
      );
    }
    if (error instanceof AiUsageConfigError) {
      throw new EnvValidationError(
        `Invalid environment configuration:\n  - AI_PRICE_*: ${error.message}`,
      );
    }
    throw error;
  }
  return env;
}

/** Validates only the shared settings (e.g. a producer-only context for scripts and tests). */
export function validateBaseEnv(raw: Record<string, unknown>): BaseEnv {
  return checkAi(validateWith(baseEnvSchema, raw));
}

/** Validates the HTTP API's environment (used by `ConfigModule` in `AppModule`). */
export function validateEnv(raw: Record<string, unknown>): Env {
  const env = checkAi(validateWith(envSchema, raw));
  const admin = adminEnvProblems(env);
  if (admin.length > 0) {
    throw new EnvValidationError(
      `Invalid environment configuration:\n${admin.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
  return env;
}

/** Validates the worker's environment (used by `ConfigModule` in `WorkerModule`). */
export function validateWorkerEnv(raw: Record<string, unknown>): WorkerEnv {
  return checkAi(validateWith(workerEnvSchema, raw));
}
