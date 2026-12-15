import 'reflect-metadata';
import { RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { MetadataScanner, type ModulesContainer, Reflector } from '@nestjs/core';
import {
  ADMIN_PERMISSION_METADATA,
  adminRouteAccess,
  adminRouteRequirement,
  routeAuthPolicy,
  type AdminAccess,
  type AdminRouteRequirement,
  type RouteAuthPolicy,
} from '../../src/common/auth/index.js';
import { routeRateLimitPolicies } from '../../src/rate-limit/index.js';

/**
 * The route inventory of the authorization review (backlog P10-13 part 2): every handler every
 * controller of a Nest application registers, read from Nest's own routing metadata (no network,
 * no database), with what the guards will enforce on it. Shared by the static review test
 * (`authz-review.e2e.test.ts`) and the behavioural one (`authz-review.int.test.ts`), so both walk
 * exactly the routes the app serves — a new route is reviewed the moment it exists.
 */
export interface InventoryRoute {
  /** `METHOD /path` without the `/api/v1` prefix, e.g. `GET /habits/:habitId`. */
  key: string;
  method: string;
  path: string;
  /** Customer session policy (global AuthGuard). Admin routes are always `required` here. */
  policy: RouteAuthPolicy;
  /** Admin access level, or `null` for a customer / platform route (ADR-0083). */
  admin: AdminAccess | null;
  /** The permission and step-up the admin authenticator enforces (ADR-0086). */
  requirement: AdminRouteRequirement;
  /** The raw `@RequireAdminPermission()` value as declared (to catch a name not in the catalogue). */
  declaredPermission: unknown;
  /** Rate-limit classes the route counts against (`default` first); `[]` = `@SkipRateLimit()`. */
  rateLimits: string[];
  /** Path parameters, in order (`:habitId` → `habitId`). */
  params: string[];
  controller: string;
  handler: string;
}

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

/** Every routed handler of every controller registered in `modules`, sorted by key. */
export function routeInventory(modules: ModulesContainer): InventoryRoute[] {
  const reflector = new Reflector();
  const scanner = new MetadataScanner();
  const controllers = new Set<Type<unknown>>();
  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      if (typeof wrapper.metatype === 'function')
        controllers.add(wrapper.metatype as Type<unknown>);
    }
  }
  const routes: InventoryRoute[] = [];
  for (const controller of controllers) {
    const prefixes = [Reflect.getMetadata(PATH_METADATA, controller) as string | string[]].flat();
    const prototype = controller.prototype as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name] as (...args: never[]) => unknown;
      const paths = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
      if (paths === undefined) continue;
      const method = METHODS[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod] ?? '?';
      for (const prefix of prefixes) {
        for (const p of [paths].flat()) {
          const path = `/${[prefix, p]
            .flatMap((x) => (x ?? '').split('/'))
            .filter(Boolean)
            .join('/')}`;
          routes.push({
            key: `${method} ${path}`,
            method,
            path,
            policy: routeAuthPolicy(reflector, handler, controller),
            admin: adminRouteAccess(reflector, handler, controller),
            requirement: adminRouteRequirement(reflector, handler, controller),
            declaredPermission: reflector.getAllAndOverride<unknown>(ADMIN_PERMISSION_METADATA, [
              handler,
              controller,
            ]),
            rateLimits: routeRateLimitPolicies(reflector, handler, controller).map((x) => x.name),
            params: [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]!),
            controller: controller.name,
            handler: name,
          });
        }
      }
    }
  }
  return routes.sort((a, b) => a.key.localeCompare(b.key));
}

/** Whether a request with this method changes state (everything but GET / HEAD / OPTIONS). */
export const isMutating = (method: string) => !['GET', 'HEAD', 'OPTIONS'].includes(method);
