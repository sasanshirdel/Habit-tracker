import { Body, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  AdminManagementService,
  type AdminActor,
  type AdminSummary,
} from './admin-management.service.js';
import { isAdminRoleName } from './admin-rbac.js';
import {
  adminIdParamSchema,
  adminInviteBodySchema,
  adminRoleChangeBodySchema,
  type AdminInvitationReissueResponse,
  type AdminInvitationResponse,
  type AdminInviteInput,
  type AdminListResponse,
  type AdminRoleChangeInput,
  type AdminSummaryResponse,
} from './admin.schemas.js';

/**
 * Admin management under `/api/v1/admin/admins` (backlog P10-04, ADR-0086). Not in the OpenAPI
 * document (ADR-0005). Every route declares its permission; every write also needs a fresh
 * step-up (the catalogue marks `admins.invite`, `admins.roles.change`, `admins.disable`) and is
 * audited; the role hierarchy and last-Owner rules live in {@link AdminManagementService}.
 *
 * - `GET /` — `admins.read`: every admin identity (no hashes, secrets or tokens).
 * - `POST invitations` `{ email, role }` — `admins.invite`: a `pending` identity and a single-use
 *   enrolment token (returned once, ≤ 30 min) for `/admin/enrolment` (the P10-02 flow).
 * - `POST :id/invitation` — `admins.invite`: a new token for a still-pending invitee.
 * - `PUT :id/role` `{ role }` — `admins.roles.change` (Owner only).
 * - `POST :id/disable`, `POST :id/enable` — `admins.disable`.
 */
@AdminController('admins')
export class AdminManagementController {
  constructor(private readonly management: AdminManagementService) {}

  @RequireAdminPermission('admins.read')
  @Get()
  async list(): Promise<AdminListResponse> {
    return { items: (await this.management.list()).map(summary) };
  }

  @RequireAdminPermission('admins.invite')
  @HttpCode(HttpStatus.CREATED)
  @Post('invitations')
  async invite(
    @Body(new ZodValidationPipe(adminInviteBodySchema)) body: AdminInviteInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminInvitationResponse> {
    const issued = await this.management.invite(actorOf(admin), body);
    return {
      admin: summary(issued.admin),
      enrolmentToken: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
    };
  }

  @RequireAdminPermission('admins.invite')
  @HttpCode(HttpStatus.OK)
  @Post(':id/invitation')
  async reissue(
    @Param('id', new ZodValidationPipe(adminIdParamSchema)) id: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminInvitationReissueResponse> {
    const issued = await this.management.reissueInvitation(actorOf(admin), id);
    return { enrolmentToken: issued.token, expiresAt: issued.expiresAt.toISOString() };
  }

  @RequireAdminPermission('admins.roles.change')
  @Put(':id/role')
  async changeRole(
    @Param('id', new ZodValidationPipe(adminIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(adminRoleChangeBodySchema)) body: AdminRoleChangeInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSummaryResponse> {
    return summary(await this.management.changeRole(actorOf(admin), id, body.role));
  }

  @RequireAdminPermission('admins.disable')
  @HttpCode(HttpStatus.OK)
  @Post(':id/disable')
  async disable(
    @Param('id', new ZodValidationPipe(adminIdParamSchema)) id: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSummaryResponse> {
    return summary(await this.management.disable(actorOf(admin), id));
  }

  @RequireAdminPermission('admins.disable')
  @HttpCode(HttpStatus.OK)
  @Post(':id/enable')
  async enable(
    @Param('id', new ZodValidationPipe(adminIdParamSchema)) id: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSummaryResponse> {
    return summary(await this.management.enable(actorOf(admin), id));
  }
}

function actorOf(admin: AdminPrincipal): AdminActor {
  if (!isAdminRoleName(admin.role)) {
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'ADMIN_PERMISSION_DENIED',
      'Your admin role does not allow this action.',
    );
  }
  return { adminId: admin.adminId, role: admin.role };
}

function summary(admin: AdminSummary): AdminSummaryResponse {
  return {
    id: admin.id,
    email: admin.email,
    role: admin.role,
    status: admin.status,
    mfaEnrolled: admin.mfaEnrolled,
    createdAt: admin.createdAt.toISOString(),
  };
}
