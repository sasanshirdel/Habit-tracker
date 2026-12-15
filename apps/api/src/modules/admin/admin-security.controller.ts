import { Get, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminSecurityEventsQuerySchema,
  type AdminAuditChainResponse,
  type AdminSecurityEventsQuery,
  type AdminSecurityEventsResponse,
  type AdminSecurityOverviewResponse,
} from './admin-security.schemas.js';
import { AdminSecurityService, type SecurityViewer } from './admin-security.service.js';

/**
 * The admin security view under `/api/v1/admin/security` (backlog P10-13 part 1, ADR-0099). Not
 * in the OpenAPI document (ADR-0005). Read-only; every route needs `security.read` (Owner and
 * Super Admin; no step-up) and every read is audited `admin.security.viewed` in its transaction.
 *
 * - `GET overview` — counts per event type (15 min, 24 h, 7 d) and the threshold flags.
 * - `GET events?type=&source=admin|customer&hours=1|24|168|720|2160&limit=1–200` — the latest
 *   admin security events (audit records, by id and `seq`) and aggregated customer signals.
 * - `GET audit-chain` — verifies the admin audit log's hash chain now (read-only) and returns the
 *   head `seq` / hash.
 */
@AdminController('security')
export class AdminSecurityController {
  constructor(private readonly security: AdminSecurityService) {}

  @RequireAdminPermission('security.read')
  @Get('overview')
  overview(@CurrentAdmin() admin: AdminPrincipal): Promise<AdminSecurityOverviewResponse> {
    return this.security.overview(viewerOf(admin));
  }

  @RequireAdminPermission('security.read')
  @Get('events')
  events(
    @Query(new ZodValidationPipe(adminSecurityEventsQuerySchema)) query: AdminSecurityEventsQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSecurityEventsResponse> {
    return this.security.events(viewerOf(admin), query);
  }

  @RequireAdminPermission('security.read')
  @Get('audit-chain')
  auditChain(@CurrentAdmin() admin: AdminPrincipal): Promise<AdminAuditChainResponse> {
    return this.security.auditChain(viewerOf(admin));
  }
}

function viewerOf(admin: AdminPrincipal): SecurityViewer {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
