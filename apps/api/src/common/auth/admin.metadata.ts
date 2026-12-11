import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  HttpStatus,
  SetMetadata,
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants.js';
import type { Reflector } from '@nestjs/core';
import { ApiException } from '../errors/api-exception.js';
import {
  ADMIN_PERMISSIONS,
  isAdminPermissionName,
  type AdminPermissionName,
} from './admin-permissions.js';

/**
 * Platform side of the **administrative** identity domain (backlog P10-01, ADR-0005, ADR-0083).
 *
 * Admin routes live under `/api/v1/admin/*` only. A route is an admin route when its controller
 * path starts with `admin` **or** it carries {@link ADMIN_ROUTE_METADATA} (set by the admin
 * module's `@AdminController()`); either is enough, so a controller that forgets the marker but
 * sits under `admin/` is still treated as an admin route — with the strictest access level.
 *
 * The global customer `AuthGuard` (identity module) hands every admin route to the
 * {@link ADMIN_AUTHENTICATOR} (admin module) and never applies customer sessions to it; when no
 * admin authenticator is registered, admin routes answer 401 (fail closed). Customer `@Public()`
 * means nothing on an admin route. These declarations live in the platform (`common/`) so the
 * identity guard and the rate limiter can recognise admin routes without importing the admin
 * module (ADR-0006, ADR-0016).
 */

export const ADMIN_ROUTE_METADATA = 'habit:admin:route';
export const ADMIN_ACCESS_METADATA = 'habit:admin:access';

/**
 * What an admin route requires (strictest first; unmarked admin routes → `mfa`):
 * - `mfa` (default): an active admin session that completed MFA (P10-03). Until P10-03 lands no
 *   session can reach this level over HTTP, so every such route answers 403
 *   `ADMIN_MFA_REQUIRED` to a password-only session;
 * - `session`: any active admin session, also one still waiting for its MFA step
 *   (`@AdminBeforeMfa()`: the session read, sign-out, and P10-03's MFA verification routes);
 * - `optional`: served without a session, but a presented live admin session is resolved and then
 *   CSRF-checked (`@AdminPublic({ session: 'optional' })`: sign-out);
 * - `public`: no session is looked up (`@AdminPublic()`: sign-in). Origin-checked like any unsafe
 *   request.
 */
export type AdminAccess = 'mfa' | 'session' | 'optional' | 'public';

/** Marks a controller as part of the admin API (set by `@AdminController()`). */
export function AdminRouteMarker(): ClassDecorator {
  return SetMetadata(ADMIN_ROUTE_METADATA, true);
}

/** Admin route reachable without an admin session (reviewed allow-list in route-guards test). */
export function AdminPublic(
  options: { session?: 'optional' } = {},
): MethodDecorator & ClassDecorator {
  return SetMetadata(
    ADMIN_ACCESS_METADATA,
    (options.session === 'optional' ? 'optional' : 'public') satisfies AdminAccess,
  );
}

/** Admin route reachable by an admin session that has not completed MFA yet (reviewed list). */
export function AdminBeforeMfa(): MethodDecorator & ClassDecorator {
  return SetMetadata(ADMIN_ACCESS_METADATA, 'session' satisfies AdminAccess);
}

export const ADMIN_PERMISSION_METADATA = 'habit:admin:permission';
export const ADMIN_STEP_UP_METADATA = 'habit:admin:step-up';

/**
 * Declares the permission an admin route requires (backlog P10-04, ADR-0086). Every admin route
 * at the `mfa` level declares one (or `@AdminSelfService()`); the admin authenticator refuses the
 * route to a role without it (403 `ADMIN_PERMISSION_DENIED`) and, for a step-up permission, to a
 * session without a fresh second-factor verification (403 `ADMIN_STEP_UP_REQUIRED`). A method
 * declaration overrides the controller's.
 */
export function RequireAdminPermission(
  permission: AdminPermissionName,
): MethodDecorator & ClassDecorator {
  if (!isAdminPermissionName(permission)) throw new Error('Unknown admin permission.');
  return SetMetadata(ADMIN_PERMISSION_METADATA, permission);
}

/**
 * An admin route about the signed-in admin's **own** account (session, MFA factors, step-up): any
 * role may use it, but it is still an explicit, reviewed declaration (route-guards test).
 */
export function AdminSelfService(): MethodDecorator & ClassDecorator {
  return SetMetadata(ADMIN_PERMISSION_METADATA, 'self');
}

/**
 * Requires a fresh step-up on a route whose permission alone does not (e.g. own-account MFA
 * changes, PRD §4.5 "changing MFA settings").
 */
export function RequireAdminStepUp(): MethodDecorator & ClassDecorator {
  return SetMetadata(ADMIN_STEP_UP_METADATA, true);
}

/** What an admin route declares: its permission (`self` = own account) and whether step-up. */
export interface AdminRouteRequirement {
  /** `null`: nothing declared — refused at the `mfa` level (deny by default). */
  readonly permission: AdminPermissionName | 'self' | null;
  readonly stepUp: boolean;
}

type Handler = ReturnType<ExecutionContext['getHandler']>;
type Controller = ReturnType<ExecutionContext['getClass']>;

const ADMIN_PATH = /^\/*admin(\/|$)/;

/** Whether a controller is part of the admin API (marker, or a path under `admin/`). */
export function isAdminController(reflector: Reflector, controller: Controller): boolean {
  if (reflector.get<boolean | undefined>(ADMIN_ROUTE_METADATA, controller) === true) return true;
  const paths = Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined;
  return [paths ?? []].flat().some((p) => ADMIN_PATH.test(p));
}

/**
 * The admin access level of a route, or `null` for a customer/platform route. An admin route
 * without an access marker is `mfa` (deny by default).
 */
export function adminRouteAccess(
  reflector: Reflector,
  handler: Handler,
  controller: Controller,
): AdminAccess | null {
  if (!isAdminController(reflector, controller)) return null;
  return (
    reflector.getAllAndOverride<AdminAccess | undefined>(ADMIN_ACCESS_METADATA, [
      handler,
      controller,
    ]) ?? 'mfa'
  );
}

/** The permission and step-up an admin route declares (see {@link RequireAdminPermission}). */
export function adminRouteRequirement(
  reflector: Reflector,
  handler: Handler,
  controller: Controller,
): AdminRouteRequirement {
  const declared = reflector.getAllAndOverride<unknown>(ADMIN_PERMISSION_METADATA, [
    handler,
    controller,
  ]);
  const permission =
    declared === 'self' ? 'self' : isAdminPermissionName(declared) ? declared : null;
  const marked =
    reflector.getAllAndOverride<boolean | undefined>(ADMIN_STEP_UP_METADATA, [
      handler,
      controller,
    ]) === true;
  const stepUp =
    marked ||
    (permission !== null && permission !== 'self' && ADMIN_PERMISSIONS[permission].stepUp);
  return { permission, stepUp };
}

/**
 * Authenticates requests to admin routes (provided by the admin module under this token). Throws
 * the API error to answer; returns normally when the request may proceed.
 */
export const ADMIN_AUTHENTICATOR = Symbol('ADMIN_AUTHENTICATOR');

export interface AdminAuthenticator {
  authenticate(
    req: IncomingMessage,
    res: ServerResponse,
    access: AdminAccess,
    requirement: AdminRouteRequirement,
  ): Promise<void>;
}

/** The signed-in administrator of a request. Opaque internal ids only — no email, no token. */
export interface AdminPrincipal {
  readonly adminId: string;
  readonly sessionId: string;
  /** Whether the session completed MFA (P10-03). */
  readonly mfaVerified: boolean;
  /** The identity's role, read on every request (P10-04: a role change applies at once). */
  readonly role: string;
}

const adminPrincipals = new WeakMap<IncomingMessage, AdminPrincipal>();

/** Records the authenticated administrator on the request (admin authenticator only). */
export function attachAdminPrincipal(req: IncomingMessage, principal: AdminPrincipal): void {
  adminPrincipals.set(req, principal);
}

/** The administrator the admin authenticator attached, if any. */
export function adminPrincipalOf(req: IncomingMessage): AdminPrincipal | undefined {
  return adminPrincipals.get(req);
}

/**
 * Handler parameter with the signed-in administrator: `@CurrentAdmin() admin: AdminPrincipal`.
 * Throws 401 when there is none (use `{ optional: true }` on `optional` routes). A customer
 * principal is never an admin principal: the two live in separate maps.
 */
export const CurrentAdmin = createParamDecorator(
  (options: { optional?: boolean } | undefined, ctx: ExecutionContext) => {
    const principal = adminPrincipalOf(ctx.switchToHttp().getRequest<IncomingMessage>());
    if (!principal && !options?.optional) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    return principal;
  },
);
