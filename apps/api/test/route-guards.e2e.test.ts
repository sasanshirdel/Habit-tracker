import 'reflect-metadata';
import {
  Controller,
  Delete,
  Get,
  Module,
  Patch,
  Post,
  Put,
  RequestMethod,
  type INestApplication,
  type Type,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.factory.js';
import {
  CurrentUser,
  Public,
  adminRouteAccess,
  adminRouteRequirement,
  type AdminAccess,
  type AdminRouteRequirement,
  RequireVerifiedEmail,
  routeAuthPolicy,
  type RequestPrincipal,
  type RouteAuthPolicy,
} from '../src/common/auth/index.js';
import {
  LOGIN_THROTTLE_STORE,
  MemoryLoginThrottleStore,
  SessionService,
  csrfTokenFor,
  type ActiveSession,
} from '../src/modules/identity/index.js';
import { isIdempotentRoute } from '../src/common/idempotency/idempotent.js';
import { isMaintenanceExempt, routeSystemModule } from '../src/common/system/index.js';
import { MemoryRateLimitStore, RATE_LIMIT_STORE } from '../src/rate-limit/index.js';

// Backlog P2-03 (ADR-0019): deny by default.
// 1. Route inventory: every route the app registers is either protected by the global AuthGuard
//    (and really answers 401 without a session) or explicitly marked public and listed below.
//    Adding a public route — or forgetting the guard — fails this file.
// 2. Authorization matrix scaffold: session state × origin × CSRF token × method → status, on
//    test routes, with SessionService stubbed (the real session rules run on PostgreSQL in
//    test/auth.int.test.ts).

/**
 * The reviewed list of routes reachable without a session. Change it only together with a
 * security review of the route (ADR-0019). The OpenAPI document (`/api/docs/openapi.json`) is a
 * plain Express handler outside Nest's router, off in production (ADR-0012), and not listed.
 */
const PUBLIC_ROUTES: Record<string, Exclude<RouteAuthPolicy, 'required'>> = {
  'GET /health': 'public',
  'GET /health/ready': 'public',
  'POST /auth/register': 'public',
  'POST /auth/login': 'public',
  'POST /auth/logout': 'optional',
  // P2-04 (ADR-0021): the emailed link's token is the credential; origin-checked, `auth` class.
  'POST /auth/verification/confirm': 'public',
  // P2-05 (ADR-0022): anyone can ask for a reset link (identical 202 for every address, per-address
  // limit) and the emailed token is the credential of the reset; origin-checked, `auth` class.
  'POST /auth/password-reset/request': 'public',
  'POST /auth/password-reset/confirm': 'public',
  // P2-10 (ADR-0025): a deleted account has no session; the emailed restore token is the
  // credential; origin-checked, `auth` class.
  'POST /auth/account-restore': 'public',
  // P8-06 (ADR-0072): notification emails' unsubscribe links (RFC 8058 one-click). The signed
  // token is the only credential and can only turn one category's email off; `auth` class.
  'GET /notifications/unsubscribe': 'public',
  'POST /notifications/unsubscribe': 'public',
  // P9-07 (ADR-0078): payment provider webhooks. The HMAC signature over the raw body (with a
  // 300 s timestamp window) is the credential; no session, so no CSRF token; origin-checked;
  // 404 unless the provider is configured with `webhooks` (always 404 with `none`).
  'POST /billing/webhooks/:provider': 'public',
  // P9-05 (ADR-0079): the redirect gateway's browser return (Zarinpal `Authority` / `Status`).
  // A safe GET; the query is never trusted — the outcome is a server-side verify of a payment we
  // created, applied idempotently; 404 unless a redirect provider is configured (always with
  // `none`); answers a 303 to the web app.
  'GET /billing/callback/:provider': 'public',
  // P10-12 (ADR-0091): which modules are available and whether maintenance is on — the web app
  // needs it before sign-in. No configuration value, secret or admin data; default rate limit.
  'GET /system/status': 'public',
};

/**
 * The reviewed list of customer/platform routes that keep answering during maintenance (P10-12,
 * ADR-0091): probes, the status the web app reads, money-carrying provider callbacks, and
 * one-click unsubscribe. Every other non-admin route answers 503 `MAINTENANCE`.
 */
const MAINTENANCE_EXEMPT_ROUTES = [
  'GET /health',
  'GET /health/ready',
  'GET /system/status',
  'POST /billing/webhooks/:provider',
  'GET /billing/callback/:provider',
  'GET /notifications/unsubscribe',
  'POST /notifications/unsubscribe',
];

/**
 * The optional module each customer route belongs to (P10-12, ADR-0091), by path prefix; a route
 * not matched here belongs to a core module (or the platform) and has no switch. Pinned so a new
 * controller of an optional area cannot forget `@RequiresModule()`, and a core route can never
 * gain one.
 */
const MODULE_PREFIXES: [prefix: string, module: string][] = [
  // `/analytics` (the overview dashboard's metrics) is core: the overview never goes away.
  ['/ai', 'ai_coach'],
  ['/insights', 'insights'],
  // Only starting a payment: history, cancel / resume and the portal stay available.
  ['/billing/checkout', 'payments'],
  ['/billing/coupons', 'payments'],
  ['/captures', 'captures'],
  ['/focus', 'focus'],
  ['/goals', 'goals'],
  ['/journal', 'journal'],
  ['/planner', 'planner'],
  ['/experiments', 'insights'],
  ['/recommendations', 'insights'],
  ['/reviews', 'reviews'],
  ['/tasks', 'tasks'],
  ['/task-tags', 'tasks'],
  ['/wellbeing', 'wellbeing'],
];

/**
 * The reviewed list of **admin** routes (P10-01, ADR-0083) and what each requires. Admin routes are
 * a separate identity domain: the customer session and `@Public()` never apply to them. Every
 * admin route needs an MFA-complete admin session (`mfa`) unless listed here with a weaker level —
 * change a level only together with a security review (ADR-0083).
 */
const ADMIN_ROUTES: Record<string, AdminAccess> = {
  'POST /admin/auth/login': 'public',
  'GET /admin/auth/session': 'session',
  'POST /admin/auth/logout': 'optional',
  // P10-03 (ADR-0084): the MFA steps a password-only session needs. Enrolment from a
  // password-only session is refused once the identity has a confirmed factor (service check).
  'GET /admin/mfa': 'session',
  'POST /admin/mfa/totp/enrolment': 'session',
  'POST /admin/mfa/totp/enrolment/confirm': 'session',
  'POST /admin/mfa/verify': 'session',
  'POST /admin/mfa/recovery-codes': 'mfa',
  'DELETE /admin/mfa/totp': 'mfa',
  // P10-03 passkeys (ADR-0088): registration and authentication options/verification are MFA
  // steps (the service refuses a password-only session once a factor exists, and requires a
  // fresh step-up to add a passkey after that); list and removal need MFA.
  'POST /admin/mfa/passkeys/registration/options': 'session',
  'POST /admin/mfa/passkeys/registration/verify': 'session',
  'POST /admin/mfa/passkeys/authentication/options': 'session',
  'GET /admin/mfa/passkeys': 'mfa',
  'DELETE /admin/mfa/passkeys/:id': 'mfa',
  // P10-02 (ADR-0085): enrolment with the CLI's single-use token (the token is the credential).
  'POST /admin/enrolment/start': 'public',
  'POST /admin/enrolment/complete': 'public',
  // P10-04 (ADR-0086): step-up and admin management (permissions below).
  'POST /admin/auth/step-up': 'mfa',
  'GET /admin/admins': 'mfa',
  'POST /admin/admins/invitations': 'mfa',
  'POST /admin/admins/:id/invitation': 'mfa',
  'PUT /admin/admins/:id/role': 'mfa',
  'POST /admin/admins/:id/disable': 'mfa',
  'POST /admin/admins/:id/enable': 'mfa',
  // P10-05 (ADR-0087): the audit log viewer.
  'GET /admin/audit-events': 'mfa',
  // P10-06 part 2 (ADR-0090): aggregate-only owner dashboard metrics.
  'GET /admin/dashboard/overview': 'mfa',
  'GET /admin/dashboard/period': 'mfa',
  'GET /admin/dashboard/health': 'mfa',
  // P10-12 (ADR-0091): module switches and maintenance mode.
  'GET /admin/system/modules': 'mfa',
  'PUT /admin/system/modules/:key': 'mfa',
  'GET /admin/system/maintenance': 'mfa',
  'PUT /admin/system/maintenance': 'mfa',
  'GET /admin/system/jobs': 'mfa',
  'GET /admin/system/jobs/:queue/failed': 'mfa',
  'POST /admin/system/jobs/:queue/failed/:jobId/retry': 'mfa',
  'GET /admin/system/errors': 'mfa',
  // P10-08 part 1 (ADR-0092): billing administration.
  'GET /admin/billing/plans': 'mfa',
  'GET /admin/billing/subscriptions': 'mfa',
  'GET /admin/billing/payments': 'mfa',
  'GET /admin/billing/gateways': 'mfa',
  'PUT /admin/billing/gateways/:provider': 'mfa',
  'GET /admin/billing/users/lookup': 'mfa',
  'POST /admin/billing/users/:userId/plan/grant': 'mfa',
  'POST /admin/billing/users/:userId/plan/revoke': 'mfa',
  // P10-08 part 2 (ADR-0095): operations views, coupons, plan draft versions.
  'GET /admin/billing/operations/reconciliation': 'mfa',
  'GET /admin/billing/operations/webhooks': 'mfa',
  'GET /admin/billing/operations/payments': 'mfa',
  'GET /admin/billing/coupons': 'mfa',
  'POST /admin/billing/coupons': 'mfa',
  'POST /admin/billing/coupons/:couponId/deactivate': 'mfa',
  'POST /admin/billing/plans/:planKey/drafts': 'mfa',
  'POST /admin/billing/plans/versions/:versionId/discard': 'mfa',
  'POST /admin/billing/plans/versions/:versionId/publish': 'mfa',
  // P9-10 part 2 (ADR-0102): the refund action and refund reads.
  'POST /admin/billing/payments/:paymentId/refunds': 'mfa',
  'GET /admin/billing/payments/:paymentId/refunds': 'mfa',
  'GET /admin/billing/refunds': 'mfa',
  // P10-07 part 1 (ADR-0094): user management.
  'GET /admin/users': 'mfa',
  'GET /admin/users/:userId': 'mfa',
  'POST /admin/users/:userId/suspend': 'mfa',
  'POST /admin/users/:userId/restore': 'mfa',
  'POST /admin/users/:userId/sign-out': 'mfa',
  // P10-09 part 1 (ADR-0096): AI management console.
  'GET /admin/ai/config': 'mfa',
  'PUT /admin/ai/config': 'mfa',
  'GET /admin/ai/usage': 'mfa',
  'GET /admin/ai/users/:userId/usage': 'mfa',
  'GET /admin/ai/prompts': 'mfa',
  'POST /admin/ai/prompts/:key/activate': 'mfa',
  // P10-10 part 1 (ADR-0097): help content administration.
  'GET /admin/content/entries': 'mfa',
  'GET /admin/content/entries/:entryId': 'mfa',
  'POST /admin/content/entries': 'mfa',
  'PUT /admin/content/entries/:entryId/draft': 'mfa',
  'POST /admin/content/entries/:entryId/draft/discard': 'mfa',
  'POST /admin/content/entries/:entryId/publish': 'mfa',
  'POST /admin/content/entries/:entryId/rollback': 'mfa',
  'POST /admin/content/entries/:entryId/unpublish': 'mfa',
  // P10-11 part 1 (ADR-0098): support ticket administration.
  'GET /admin/support/tickets': 'mfa',
  'GET /admin/support/tickets/:ticketId': 'mfa',
  'POST /admin/support/tickets/:ticketId/reply': 'mfa',
  'POST /admin/support/tickets/:ticketId/status': 'mfa',
  'POST /admin/support/tickets/:ticketId/assign': 'mfa',
  // P10-13 part 1 (ADR-0099): security monitoring view (read-only).
  'GET /admin/security/overview': 'mfa',
  'GET /admin/security/events': 'mfa',
  'GET /admin/security/audit-chain': 'mfa',
};

/**
 * The reviewed permission of every MFA-level admin route (P10-04, ADR-0086): a catalogue
 * permission, or `self` (the signed-in admin's own account), and whether it needs a fresh step-up.
 * An admin route without a declaration fails this file, the admin module's start-up check and
 * every request (deny by default). Change only together with a security review.
 */
const ADMIN_ROUTE_PERMISSIONS: Record<string, AdminRouteRequirement> = {
  'POST /admin/mfa/recovery-codes': { permission: 'self', stepUp: true },
  'DELETE /admin/mfa/totp': { permission: 'self', stepUp: true },
  'GET /admin/mfa/passkeys': { permission: 'self', stepUp: false },
  'DELETE /admin/mfa/passkeys/:id': { permission: 'self', stepUp: true },
  'POST /admin/auth/step-up': { permission: 'self', stepUp: false },
  'GET /admin/admins': { permission: 'admins.read', stepUp: false },
  'POST /admin/admins/invitations': { permission: 'admins.invite', stepUp: true },
  'POST /admin/admins/:id/invitation': { permission: 'admins.invite', stepUp: true },
  'PUT /admin/admins/:id/role': { permission: 'admins.roles.change', stepUp: true },
  'POST /admin/admins/:id/disable': { permission: 'admins.disable', stepUp: true },
  'POST /admin/admins/:id/enable': { permission: 'admins.disable', stepUp: true },
  'GET /admin/audit-events': { permission: 'audit.read', stepUp: false },
  'GET /admin/dashboard/overview': { permission: 'dashboard.read', stepUp: false },
  'GET /admin/dashboard/period': { permission: 'dashboard.read', stepUp: false },
  'GET /admin/dashboard/health': { permission: 'dashboard.read', stepUp: false },
  'GET /admin/system/modules': { permission: 'system.read', stepUp: false },
  'PUT /admin/system/modules/:key': { permission: 'system.flags.write', stepUp: true },
  'GET /admin/system/maintenance': { permission: 'system.read', stepUp: false },
  'PUT /admin/system/maintenance': { permission: 'system.maintenance.write', stepUp: true },
  'GET /admin/system/jobs': { permission: 'system.read', stepUp: false },
  'GET /admin/system/jobs/:queue/failed': { permission: 'system.read', stepUp: false },
  'POST /admin/system/jobs/:queue/failed/:jobId/retry': {
    permission: 'system.jobs.write',
    stepUp: true,
  },
  'GET /admin/system/errors': { permission: 'system.read', stepUp: false },
  'GET /admin/billing/plans': { permission: 'plans.read', stepUp: false },
  'GET /admin/billing/subscriptions': { permission: 'subscriptions.read', stepUp: false },
  'GET /admin/billing/payments': { permission: 'payments.read', stepUp: false },
  'GET /admin/billing/gateways': { permission: 'payments.read', stepUp: false },
  'PUT /admin/billing/gateways/:provider': { permission: 'payments.providers.write', stepUp: true },
  'GET /admin/billing/users/lookup': { permission: 'subscriptions.read', stepUp: false },
  'POST /admin/billing/users/:userId/plan/grant': {
    permission: 'subscriptions.adjust',
    stepUp: true,
  },
  'POST /admin/billing/users/:userId/plan/revoke': {
    permission: 'subscriptions.adjust',
    stepUp: true,
  },
  'GET /admin/billing/operations/reconciliation': { permission: 'payments.read', stepUp: false },
  'GET /admin/billing/operations/webhooks': { permission: 'payments.read', stepUp: false },
  'GET /admin/billing/operations/payments': { permission: 'payments.read', stepUp: false },
  'GET /admin/billing/coupons': { permission: 'coupons.read', stepUp: false },
  'POST /admin/billing/coupons': { permission: 'coupons.write', stepUp: true },
  'POST /admin/billing/coupons/:couponId/deactivate': { permission: 'coupons.write', stepUp: true },
  'POST /admin/billing/plans/:planKey/drafts': { permission: 'plans.write', stepUp: true },
  'POST /admin/billing/plans/versions/:versionId/discard': {
    permission: 'plans.write',
    stepUp: true,
  },
  'POST /admin/billing/plans/versions/:versionId/publish': {
    permission: 'plans.write',
    stepUp: true,
  },
  'POST /admin/billing/payments/:paymentId/refunds': {
    permission: 'payments.refund',
    stepUp: true,
  },
  'GET /admin/billing/payments/:paymentId/refunds': { permission: 'payments.read', stepUp: false },
  'GET /admin/billing/refunds': { permission: 'payments.read', stepUp: false },
  'GET /admin/users': { permission: 'users.read', stepUp: false },
  'GET /admin/users/:userId': { permission: 'users.read', stepUp: false },
  'POST /admin/users/:userId/suspend': { permission: 'users.suspend', stepUp: true },
  'POST /admin/users/:userId/restore': { permission: 'users.suspend', stepUp: true },
  'POST /admin/users/:userId/sign-out': { permission: 'users.suspend', stepUp: true },
  'GET /admin/ai/config': { permission: 'ai.read', stepUp: false },
  'PUT /admin/ai/config': { permission: 'ai.config.write', stepUp: true },
  'GET /admin/ai/usage': { permission: 'ai.read', stepUp: false },
  // Also needs `users.read`, checked by the service (one account's counts, audited).
  'GET /admin/ai/users/:userId/usage': { permission: 'ai.read', stepUp: false },
  'GET /admin/ai/prompts': { permission: 'ai.read', stepUp: false },
  'POST /admin/ai/prompts/:key/activate': { permission: 'ai.config.write', stepUp: true },
  'GET /admin/content/entries': { permission: 'content.read', stepUp: false },
  'GET /admin/content/entries/:entryId': { permission: 'content.read', stepUp: false },
  'POST /admin/content/entries': { permission: 'content.write', stepUp: false },
  'PUT /admin/content/entries/:entryId/draft': { permission: 'content.write', stepUp: false },
  'POST /admin/content/entries/:entryId/draft/discard': {
    permission: 'content.write',
    stepUp: false,
  },
  'POST /admin/content/entries/:entryId/publish': { permission: 'content.publish', stepUp: false },
  'POST /admin/content/entries/:entryId/rollback': { permission: 'content.publish', stepUp: false },
  'POST /admin/content/entries/:entryId/unpublish': {
    permission: 'content.publish',
    stepUp: false,
  },
  'GET /admin/support/tickets': { permission: 'support.tickets.read', stepUp: false },
  'GET /admin/support/tickets/:ticketId': { permission: 'support.tickets.read', stepUp: false },
  'POST /admin/support/tickets/:ticketId/reply': {
    permission: 'support.tickets.reply',
    stepUp: false,
  },
  'POST /admin/support/tickets/:ticketId/status': {
    permission: 'support.tickets.reply',
    stepUp: false,
  },
  'POST /admin/support/tickets/:ticketId/assign': {
    permission: 'support.tickets.reply',
    stepUp: false,
  },
  'GET /admin/security/overview': { permission: 'security.read', stepUp: false },
  'GET /admin/security/events': { permission: 'security.read', stepUp: false },
  'GET /admin/security/audit-chain': { permission: 'security.read', stepUp: false },
};

/**
 * The reviewed list of routes that honour an operation id (`@Idempotent()`, P8-03, ADR-0069):
 * exactly the writes the offline queue replays. Every other write refuses one (400), so sign-in,
 * account, billing and admin writes can never be replayed through sync.
 */
const IDEMPOTENT_ROUTES = [
  'PATCH /tasks/:taskId',
  'POST /captures',
  'POST /habits/:habitId/check-ins',
];

const METHODS: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.HEAD]: 'HEAD',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.ALL]: 'ALL',
};

interface RouteInfo {
  key: string;
  method: string;
  path: string;
  policy: RouteAuthPolicy;
  /** Admin access level, or `null` for a customer/platform route (P10-01). */
  admin: AdminAccess | null;
  /** Declared admin permission and step-up (P10-04). */
  requirement: AdminRouteRequirement;
  idempotent: boolean;
  /** Optional module (P10-12), and whether the route answers during maintenance. */
  module: string | null;
  maintenanceExempt: boolean;
}

/** Every routed handler of every controller in the app, with its auth policy. */
function listRoutes(app: INestApplication): RouteInfo[] {
  const reflector = new Reflector();
  const scanner = new MetadataScanner();
  const routes: RouteInfo[] = [];
  const controllers = new Set<Type<unknown>>();
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      if (typeof wrapper.metatype === 'function')
        controllers.add(wrapper.metatype as Type<unknown>);
    }
  }
  for (const controller of controllers) {
    const prefixes = [Reflect.getMetadata(PATH_METADATA, controller) as string | string[]].flat();
    const prototype = controller.prototype as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name] as (...args: never[]) => unknown;
      const paths = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
      if (paths === undefined) continue;
      const method = METHODS[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
      for (const prefix of prefixes) {
        for (const p of [paths].flat()) {
          const path = `/${[prefix, p]
            .flatMap((x) => (x ?? '').split('/'))
            .filter(Boolean)
            .join('/')}`;
          routes.push({
            key: `${method ?? '?'} ${path}`,
            method: method ?? '?',
            path,
            policy: routeAuthPolicy(reflector, handler, controller),
            admin: adminRouteAccess(reflector, handler, controller),
            requirement: adminRouteRequirement(reflector, handler, controller),
            idempotent: isIdempotentRoute(reflector, handler),
            module: routeSystemModule(reflector, handler, controller),
            maintenanceExempt: isMaintenanceExempt(reflector, handler, controller),
          });
        }
      }
    }
  }
  return routes.sort((a, b) => a.key.localeCompare(b.key));
}

const rateLimits = new MemoryRateLimitStore();

async function bootstrap(rootModule: Type<unknown>): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [rootModule] })
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue(rateLimits)
    .overrideProvider(LOGIN_THROTTLE_STORE)
    .useValue(new MemoryLoginThrottleStore())
    .overrideProvider(SessionService)
    .useValue(sessionStub)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
    logger: false,
  });
  configureApp(app as NestExpressApplication);
  await app.init();
  return app;
}

// --- Session stub: tokens are looked up in a map; everything else is "unknown". -------------
const LIVE = 'live-session-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'other-session-token-bbbbbbbbbbbbbbbbbbbbbbbbbbb';
const sessionsByToken = new Map<string, ActiveSession>([
  [
    LIVE,
    { sessionId: 's-live', userId: '0190a000-0000-7000-8000-000000000001', emailVerified: true },
  ],
  [
    OTHER,
    { sessionId: 's-other', userId: '0190a000-0000-7000-8000-000000000002', emailVerified: false },
  ],
]);
let lookups = 0;
const sessionStub = {
  resolve: (token: unknown) => {
    lookups++;
    return Promise.resolve(typeof token === 'string' ? (sessionsByToken.get(token) ?? null) : null);
  },
  revokeToken: () => Promise.resolve(false),
  revokeAllForUser: () => Promise.resolve(0),
  create: () => Promise.reject(new Error('not in this test')),
};

describe('route inventory: deny by default (AppModule)', () => {
  let app: INestApplication;
  let routes: RouteInfo[];

  beforeAll(async () => {
    app = await bootstrap(AppModule);
    routes = listRoutes(app);
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('finds the routes (sanity check of the enumeration itself)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(7);
    expect(routes.map((r) => r.key)).toContain('GET /auth/session');
    expect(routes.every((r) => r.method !== '?')).toBe(true);
  });

  it('marks exactly the reviewed routes as public', () => {
    const marked = Object.fromEntries(
      routes
        .filter((r) => r.admin === null && r.policy !== 'required')
        .map((r) => [r.key, r.policy]),
    );
    expect(marked).toEqual(PUBLIC_ROUTES);
  });

  it('admin routes (P10-01): exactly the reviewed ones, all under /admin, with their levels', () => {
    const admin = routes.filter((r) => r.admin !== null);
    expect(Object.fromEntries(admin.map((r) => [r.key, r.admin]))).toEqual(ADMIN_ROUTES);
    for (const r of routes) {
      expect({ route: r.key, admin: r.admin !== null }).toEqual({
        route: r.key,
        admin: /^\/admin(\/|$)/.test(r.path),
      });
    }
    // No admin route is customer-public by accident, and none replays operation ids.
    expect(admin.filter((r) => r.policy !== 'required' || r.idempotent)).toEqual([]);
  });

  it('admin routes (P10-04): every MFA-level route declares the reviewed permission, no other does', () => {
    const declared = routes.filter((r) => r.admin === 'mfa');
    expect(Object.fromEntries(declared.map((r) => [r.key, r.requirement]))).toEqual(
      ADMIN_ROUTE_PERMISSIONS,
    );
    // Deny by default: no MFA-level admin route without a declaration; none below that level
    // declares one (it would never be enforced there); customer routes declare none.
    expect(declared.filter((r) => r.requirement.permission === null)).toEqual([]);
    expect(
      routes
        .filter((r) => r.admin !== 'mfa')
        .filter((r) => r.requirement.permission !== null || r.requirement.stepUp),
    ).toEqual([]);
  });

  it('admin routes answer 401 without an admin session, also to a live customer session', async () => {
    const guarded = routes.filter((r) => r.admin === 'mfa' || r.admin === 'session');
    expect(guarded.length).toBeGreaterThan(0);
    for (const route of guarded) {
      const path = `/api/v1${route.path.replace(/:[A-Za-z0-9_]+/g, '0190a000-0000-7000-8000-00000000abcd')}`;
      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
      for (const cookie of [undefined, `__Host-session=${LIVE}`]) {
        // One client address sends every request: keep the `admin-mfa` class (10 / 15 min) out of
        // the way — this test is about authentication (rate limits have their own tests).
        rateLimits.reset();
        let req = request(app.getHttpServer())[method](path);
        if (cookie) req = req.set('Cookie', cookie).set('X-CSRF-Token', csrfTokenFor(LIVE));
        const res = await req;
        expect({
          route: route.key,
          cookie,
          status: res.status,
          code: res.body?.error?.code,
        }).toEqual({ route: route.key, cookie, status: 401, code: 'UNAUTHENTICATED' });
      }
    }
  });

  it('answers during maintenance on exactly the reviewed routes, never an admin route marker (P10-12)', () => {
    const exempt = routes.filter((r) => r.maintenanceExempt).map((r) => r.key);
    expect(exempt.sort()).toEqual([...MAINTENANCE_EXEMPT_ROUTES].sort());
    expect(routes.filter((r) => r.admin !== null && (r.maintenanceExempt || r.module))).toEqual([]);
  });

  it('every route of an optional module declares that module, and no other route does (P10-12)', () => {
    const expected = (path: string) =>
      MODULE_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`))?.[1] ??
      null;
    const mismatches = routes
      .filter((r) => r.admin === null)
      .filter((r) => r.module !== expected(r.path))
      .map((r) => `${r.key}: declared ${r.module}, expected ${expected(r.path)}`);
    expect(mismatches).toEqual([]);
    expect(routes.some((r) => r.module === 'ai_coach')).toBe(true);
  });

  it('honours operation ids on exactly the reviewed routes (P8-03)', () => {
    const marked = routes.filter((r) => r.idempotent).map((r) => r.key);
    expect(marked.sort()).toEqual([...IDEMPOTENT_ROUTES].sort());
    expect(routes.filter((r) => r.idempotent).every((r) => r.policy === 'required')).toBe(true);
  });

  it('answers 401 UNAUTHENTICATED on every other route without a session', async () => {
    const protectedRoutes = routes.filter((r) => r.admin === null && r.policy === 'required');
    expect(protectedRoutes.length).toBeGreaterThan(0);
    for (const route of protectedRoutes) {
      const path = `/api/v1${route.path.replace(/:[A-Za-z0-9_]+/g, '0190a000-0000-7000-8000-00000000abcd')}`;
      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
      const res = await request(app.getHttpServer())[method](path);
      expect({ route: route.key, status: res.status, code: res.body?.error?.code }).toEqual({
        route: route.key,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
  });
});

// --- Authorization matrix on test routes ------------------------------------------------------

@Controller('matrix')
class MatrixController {
  @Get('protected')
  read(@CurrentUser() user: RequestPrincipal): { userId: string } {
    return { userId: user.userId };
  }

  @Post('protected')
  create(@CurrentUser() user: RequestPrincipal): { userId: string } {
    return { userId: user.userId };
  }

  @Put('protected')
  replace(): { ok: true } {
    return { ok: true };
  }

  @Patch('protected')
  update(): { ok: true } {
    return { ok: true };
  }

  @Delete('protected')
  remove(): { ok: true } {
    return { ok: true };
  }

  @Public()
  @Post('public')
  open(): { ok: true } {
    return { ok: true };
  }

  @RequireVerifiedEmail()
  @Get('verified-only')
  verifiedOnly(@CurrentUser() user: RequestPrincipal): { userId: string } {
    return { userId: user.userId };
  }

  @Public({ session: 'optional' })
  @Post('optional')
  maybe(@CurrentUser({ optional: true }) user: RequestPrincipal | undefined): {
    userId: string | null;
  } {
    return { userId: user?.userId ?? null };
  }
}

@Module({ imports: [AppModule], controllers: [MatrixController] })
class MatrixModule {}

const TRUSTED = 'http://localhost:3000'; // CORS_ORIGINS default
type SessionCase = 'none' | 'unknown' | 'live';
type OriginCase = 'absent' | 'trusted' | 'foreign' | 'sibling' | 'cross-site-fetch';
type TokenCase = 'absent' | 'valid' | 'other-session' | 'garbage';

const COOKIE: Record<SessionCase, string | undefined> = {
  none: undefined,
  unknown: '__Host-session=unknown-token-cccccccccccccccccccccccccccccc',
  live: `__Host-session=${LIVE}`,
};
const TOKEN: Record<TokenCase, string | undefined> = {
  absent: undefined,
  valid: csrfTokenFor(LIVE),
  'other-session': csrfTokenFor(OTHER),
  garbage: 'g'.repeat(43),
};

/** The policy under test, written out independently of the guard's code. */
function expected(
  route: 'protected' | 'public' | 'optional',
  method: string,
  session: SessionCase,
  origin: OriginCase,
  token: TokenCase,
): number {
  const unsafe = method !== 'GET';
  const ok = method === 'POST' ? 201 : 200; // Nest's default success status
  if (unsafe && origin !== 'absent' && origin !== 'trusted') return 403;
  if (route === 'public') return ok;
  if (session !== 'live') return route === 'protected' ? 401 : ok;
  if (unsafe && token !== 'valid') return 403;
  return ok;
}

describe('authorization matrix (test routes, stubbed sessions)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await bootstrap(MatrixModule);
  }, 30_000);

  beforeEach(() => {
    lookups = 0;
    rateLimits.reset();
  });

  afterAll(async () => {
    await app?.close();
  });

  const sessions: SessionCase[] = ['none', 'unknown', 'live'];
  const origins: OriginCase[] = ['absent', 'trusted', 'foreign', 'sibling', 'cross-site-fetch'];
  const tokens: TokenCase[] = ['absent', 'valid', 'other-session', 'garbage'];
  const cases: [string, string, SessionCase, OriginCase, TokenCase][] = [];
  for (const [method, route] of [
    ['GET', 'protected'],
    ['POST', 'protected'],
    ['PUT', 'protected'],
    ['PATCH', 'protected'],
    ['DELETE', 'protected'],
    ['POST', 'public'],
    ['POST', 'optional'],
  ] as const) {
    for (const s of sessions)
      for (const o of origins)
        for (const t of tokens) {
          cases.push([method, route, s, o, t]);
        }
  }

  it.each(cases)('%s /matrix/%s session=%s origin=%s token=%s', async (method, route, s, o, t) => {
    let req = request(app.getHttpServer())[
      method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'
    ](`/api/v1/matrix/${route}`);
    if (COOKIE[s]) req = req.set('Cookie', COOKIE[s]);
    if (o === 'trusted') req = req.set('Origin', TRUSTED);
    if (o === 'foreign') req = req.set('Origin', 'https://attacker.example');
    if (o === 'sibling') req = req.set('Origin', 'http://evil.localhost:3000');
    if (o === 'cross-site-fetch') req = req.set('Sec-Fetch-Site', 'cross-site');
    if (TOKEN[t] !== undefined) req = req.set('X-CSRF-Token', TOKEN[t]);
    const res = await req;
    const want = expected(route as 'protected' | 'public' | 'optional', method, s, o, t);
    expect(res.status).toBe(want);
    if (want === 401) expect(res.body.error.code).toBe('UNAUTHENTICATED');
    if (want === 403) expect(res.body.error.code).toBe('CSRF_FAILED');
    if (want < 300 && route !== 'public' && s === 'live') {
      expect(res.body).toMatchObject(
        method === 'GET' || method === 'POST' ? { userId: sessionsByToken.get(LIVE)!.userId } : {},
      );
    }
  });

  it('never looks up a session on @Public() routes or for a rejected origin', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/matrix/public')
      .set('Cookie', COOKIE.live!)
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/v1/matrix/protected')
      .set('Cookie', COOKIE.live!)
      .set('Origin', 'https://attacker.example')
      .expect(403);
    expect(lookups).toBe(0);
  });

  it('@RequireVerifiedEmail(): 401 signed out, 403 EMAIL_NOT_VERIFIED unverified, 200 verified', async () => {
    const http = () => request(app.getHttpServer());
    await http().get('/api/v1/matrix/verified-only').expect(401);
    const unverified = await http()
      .get('/api/v1/matrix/verified-only')
      .set('Cookie', `__Host-session=${OTHER}`)
      .expect(403);
    expect(unverified.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    // Unverified users still reach ordinary protected routes (ADR-0021 interim policy).
    await http()
      .get('/api/v1/matrix/protected')
      .set('Cookie', `__Host-session=${OTHER}`)
      .expect(200);
    const verified = await http()
      .get('/api/v1/matrix/verified-only')
      .set('Cookie', COOKIE.live!)
      .expect(200);
    expect(verified.body).toEqual({ userId: sessionsByToken.get(LIVE)!.userId });
  });

  it('looks a session up once per request (rate limiter and guard share it)', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/matrix/protected')
      .set('Cookie', COOKIE.live!)
      .expect(200);
    expect(lookups).toBe(1);
  });

  it('clears a cookie that no longer opens a session, and only then', async () => {
    const dead = await request(app.getHttpServer())
      .get('/api/v1/matrix/protected')
      .set('Cookie', COOKIE.unknown!)
      .expect(401);
    expect(dead.headers['set-cookie']?.[0]).toMatch(/^__Host-session=; Path=\/; Max-Age=0;/);
    const live = await request(app.getHttpServer())
      .get('/api/v1/matrix/protected')
      .set('Cookie', COOKIE.live!)
      .expect(200);
    expect(live.headers['set-cookie']).toBeUndefined();
  });

  it('never takes an admin cookie as a customer session (P10-01)', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/matrix/protected')
      .set('Cookie', `__Host-admin_session=${LIVE}`)
      .expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(lookups).toBe(0);
  });

  it('gives the customer origin no CORS access to the admin API (P10-01)', async () => {
    const res = await request(app.getHttpServer())
      .options('/api/v1/admin/auth/login')
      .set('Origin', TRUSTED)
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const upper = await request(app.getHttpServer())
      .options('/API/V1/ADMIN/auth/session')
      .set('Origin', TRUSTED)
      .set('Access-Control-Request-Method', 'GET');
    expect(upper.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('lets allowed origins send the CSRF header cross-origin (CORS preflight)', async () => {
    const res = await request(app.getHttpServer())
      .options('/api/v1/matrix/protected')
      .set('Origin', TRUSTED)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-csrf-token')
      .expect(204);
    expect(res.headers['access-control-allow-headers']).toContain('X-CSRF-Token');
    const foreign = await request(app.getHttpServer())
      .options('/api/v1/matrix/protected')
      .set('Origin', 'https://attacker.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
  });
});
