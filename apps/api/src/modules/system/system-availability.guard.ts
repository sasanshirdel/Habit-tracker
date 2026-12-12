import type { ServerResponse } from 'node:http';
import { HttpStatus, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FeatureUnavailableErrorDetails } from '@habit/shared-types';
import { isAdminController } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { isMaintenanceExempt, routeSystemModule } from '../../common/system/index.js';
import { availabilityDecision } from './system-status.js';
import { SystemStatusService } from './system-status.service.js';

/**
 * Global availability guard (backlog P10-12 part 1, ADR-0091), registered right after the rate
 * limiter and before authentication, so a signed-out visitor gets the same answer as a signed-in
 * one and no session lookup is spent on a request that cannot be served.
 *
 * - **Admin routes** (`/api/v1/admin/*`) are never affected: operators keep working during
 *   maintenance and with any module off.
 * - **Maintenance**: every other route answers 503 `MAINTENANCE` (`details.message` in fa / en,
 *   `details.retryAfterSeconds`, `Retry-After` header when set) — except routes marked
 *   `@AvailableDuringMaintenance()` (health, system status, payment webhooks / callbacks, email
 *   unsubscribe; pinned in the route-guards test).
 * - **Switched-off module**: a route of a controller marked `@RequiresModule(key)` answers 503
 *   `FEATURE_UNAVAILABLE` (`details.module`) and runs nothing — the module's data is untouched.
 */
@Injectable()
export class SystemAvailabilityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly status: SystemStatusService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const handler = context.getHandler();
    const controller = context.getClass();
    if (isAdminController(this.reflector, controller)) return true;

    const decision = availabilityDecision(await this.status.snapshot(), {
      module: routeSystemModule(this.reflector, handler, controller),
      maintenanceExempt: isMaintenanceExempt(this.reflector, handler, controller),
    });
    switch (decision.kind) {
      case 'allow':
        return true;
      case 'maintenance': {
        if (decision.details.retryAfterSeconds !== null) {
          context
            .switchToHttp()
            .getResponse<ServerResponse>()
            .setHeader('Retry-After', String(decision.details.retryAfterSeconds));
        }
        throw new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'MAINTENANCE',
          'The service is under maintenance.',
          decision.details,
        );
      }
      case 'module_off': {
        const details: FeatureUnavailableErrorDetails = { module: decision.module };
        throw new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'FEATURE_UNAVAILABLE',
          'This feature is currently unavailable.',
          details,
        );
      }
    }
  }
}
