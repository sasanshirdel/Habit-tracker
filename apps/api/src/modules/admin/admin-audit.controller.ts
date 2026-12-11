import { Get, Query } from '@nestjs/common';
import { RequireAdminPermission } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminAuditListQuerySchema,
  type AdminAuditListQuery,
  type AdminAuditListResponse,
} from './admin.schemas.js';

/**
 * The admin audit log viewer under `/api/v1/admin/audit-events` (backlog P10-05, ADR-0087). Not
 * in the OpenAPI document (ADR-0005).
 *
 * - `GET /` — `audit.read` (Owner and Super Admin; no step-up — the catalogue marks it read-only):
 *   newest first, `?limit=` (1–100, default 50) and `?cursor=`, filters `actorAdminId`, `action`,
 *   `outcome`, `targetType` (+ `targetId`), `from` / `to` (ISO 8601, `[from, to)`). Returns the
 *   stored record: redacted details and before/after state, request id, client network prefix,
 *   clipped user agent — never a token, password, code or full client address.
 *
 * There is no route that changes or deletes a record (the table refuses it as well). Reading the
 * log is not itself audited (ROADMAP decision #77).
 */
@AdminController('audit-events')
export class AdminAuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @RequireAdminPermission('audit.read')
  @Get()
  async list(
    @Query(new ZodValidationPipe(adminAuditListQuerySchema)) query: AdminAuditListQuery,
  ): Promise<AdminAuditListResponse> {
    return this.audit.list(query);
  }
}
