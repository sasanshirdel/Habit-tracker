import { Controller, applyDecorators } from '@nestjs/common';
import { AdminRouteMarker } from '../../common/auth/index.js';
import { ApiExclude } from '../../openapi/index.js';

/**
 * Declares a controller of the admin API (backlog P10-01, ADR-0083): the path is always below
 * `admin/` (so `/api/v1/admin/<path>`), the controller is marked as an admin route — the global
 * `AuthGuard` then applies only the admin authenticator, never the customer session — and it is
 * left out of the public OpenAPI document (ADR-0005). Every route is `mfa` unless marked
 * `@AdminBeforeMfa()` or `@AdminPublic()`.
 */
export function AdminController(path: string): ClassDecorator {
  const sub = path.replace(/^\/+|\/+$/g, '');
  if (sub === '' || sub.split('/').includes('..'))
    throw new Error('Invalid admin controller path.');
  return applyDecorators(Controller(`admin/${sub}`), AdminRouteMarker(), ApiExclude());
}
