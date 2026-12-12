import { SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { isSystemModuleKey, type OptionalSystemModuleKey } from '@habit/shared-types';

/**
 * Platform side of module switches and maintenance mode (backlog P10-12 part 1, ADR-0091).
 *
 * Feature controllers declare the optional module they belong to with {@link RequiresModule};
 * platform routes that must keep answering during maintenance declare
 * {@link AvailableDuringMaintenance}. The global availability guard (system module) reads both.
 * They live in `common/` so feature modules and platform areas can mark their routes without
 * importing the system module (ADR-0006, ADR-0016).
 *
 * Admin routes (`/api/v1/admin/*`) are never subject to either: the operators who switch a module
 * off or start maintenance must keep working.
 */

export const SYSTEM_MODULE_METADATA = 'habit:system:module';
export const MAINTENANCE_EXEMPT_METADATA = 'habit:system:maintenance-exempt';

/**
 * Declares the optional module a controller (or route) belongs to: while that module is switched
 * off the route answers 503 `FEATURE_UNAVAILABLE` and does nothing (data untouched). Only optional
 * modules can be declared — core modules have no switch — and an unknown key fails at start-up.
 */
export function RequiresModule(module: OptionalSystemModuleKey): MethodDecorator & ClassDecorator {
  if (!isSystemModuleKey(module)) throw new Error('Unknown system module.');
  return SetMetadata(SYSTEM_MODULE_METADATA, module);
}

/**
 * A customer/platform route that keeps answering while maintenance is on (reviewed allow-list in
 * the route-guards test): health probes, the public system status, payment-provider webhooks and
 * return callbacks (money must never be lost to maintenance), and one-click email unsubscribe.
 */
export function AvailableDuringMaintenance(): MethodDecorator & ClassDecorator {
  return SetMetadata(MAINTENANCE_EXEMPT_METADATA, true);
}

type Handler = ReturnType<ExecutionContext['getHandler']>;
type Controller = ReturnType<ExecutionContext['getClass']>;

/** The optional module a route belongs to (method overrides controller), or `null`. */
export function routeSystemModule(
  reflector: Reflector,
  handler: Handler,
  controller: Controller,
): OptionalSystemModuleKey | null {
  const declared = reflector.getAllAndOverride<unknown>(SYSTEM_MODULE_METADATA, [
    handler,
    controller,
  ]);
  return isSystemModuleKey(declared) ? (declared as OptionalSystemModuleKey) : null;
}

/** Whether a route keeps answering during maintenance. */
export function isMaintenanceExempt(
  reflector: Reflector,
  handler: Handler,
  controller: Controller,
): boolean {
  return (
    reflector.getAllAndOverride<boolean | undefined>(MAINTENANCE_EXEMPT_METADATA, [
      handler,
      controller,
    ]) === true
  );
}
