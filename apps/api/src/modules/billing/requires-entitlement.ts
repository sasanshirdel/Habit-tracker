import {
  HttpStatus,
  Injectable,
  SetMetadata,
  UseGuards,
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { IncomingMessage } from 'node:http';
import type { BooleanEntitlementKey } from '@habit/shared-types';
import { ApiException } from '../../common/index.js';
import { principalOf } from '../../common/auth/index.js';
import { checkFeature } from './entitlement-enforcement.js';
import { EntitlementService } from './entitlement.service.js';

export const REQUIRED_ENTITLEMENT_METADATA = 'habit:entitlement:required';

/**
 * Server-side feature gate (backlog P9-02, ADR-0075): the route runs only when the signed-in
 * user's plan has the boolean entitlement `key`; otherwise 403 `ENTITLEMENT_REQUIRED` with
 * `details { key, limit: null, current: null }`. It runs after the global rate-limit and auth
 * guards and reads the plan once per request (`EntitlementService.forRequest`). Put it on routes
 * that **use** a feature (create, run); reads of what the user already has are never gated.
 */
@Injectable()
export class EntitlementGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlements: EntitlementService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const key = this.reflector.getAllAndOverride<BooleanEntitlementKey | undefined>(
      REQUIRED_ENTITLEMENT_METADATA,
      [context.getHandler(), context.getClass()],
    );
    if (key === undefined) return true;
    const principal = principalOf(context.switchToHttp().getRequest<IncomingMessage>());
    if (!principal) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    checkFeature(await this.entitlements.forRequest(principal, principal.userId), key);
    return true;
  }
}

/** `@RequiresEntitlement('ai.coach')` — see {@link EntitlementGuard}. */
export function RequiresEntitlement(key: BooleanEntitlementKey): MethodDecorator & ClassDecorator {
  return applyDecorators(
    SetMetadata(REQUIRED_ENTITLEMENT_METADATA, key),
    UseGuards(EntitlementGuard),
  );
}

