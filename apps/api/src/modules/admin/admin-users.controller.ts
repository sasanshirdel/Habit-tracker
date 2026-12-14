import { Body, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { adminUserIdParamSchema } from './admin-billing.schemas.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminUserActionBodySchema,
  adminUserListQuerySchema,
  type AdminUserActionInput,
  type AdminUserActionResponse,
  type AdminUserDetailView,
  type AdminUserListQuery,
  type AdminUserListResponse,
} from './admin-users.schemas.js';
import { AdminUsersService, type UsersActor } from './admin-users.service.js';

/**
 * Admin user management under `/api/v1/admin/users` (backlog P10-07 part 1, ADR-0094). Not in
 * the OpenAPI document (ADR-0005). Account metadata only — no user content.
 *
 * - `GET /` `?q=<exact id | exact e-mail>&status=active|suspended&cursor&limit` (`users.read`) —
 *   audited `admin.users.searched`.
 * - `GET /:userId` (`users.read`) — audited `admin.users.viewed`.
 * - `POST /:userId/suspend`, `POST /:userId/restore`, `POST /:userId/sign-out`
 *   `{ reason, requestKey }` (`users.suspend`, step-up) — audited with before / after; a repeat
 *   answers `{ changed: false }` and writes nothing.
 */
@AdminController('users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @RequireAdminPermission('users.read')
  @Get()
  list(
    @Query(new ZodValidationPipe(adminUserListQuerySchema)) query: AdminUserListQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminUserListResponse> {
    return this.users.list(actorOf(admin), query);
  }

  @RequireAdminPermission('users.read')
  @Get(':userId')
  detail(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminUserDetailView> {
    return this.users.detail(actorOf(admin), userId);
  }

  @RequireAdminPermission('users.suspend')
  @HttpCode(HttpStatus.OK)
  @Post(':userId/suspend')
  suspend(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(adminUserActionBodySchema)) body: AdminUserActionInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminUserActionResponse> {
    return this.users.suspend(actorOf(admin), userId, body);
  }

  @RequireAdminPermission('users.suspend')
  @HttpCode(HttpStatus.OK)
  @Post(':userId/restore')
  restore(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(adminUserActionBodySchema)) body: AdminUserActionInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminUserActionResponse> {
    return this.users.restore(actorOf(admin), userId, body);
  }

  @RequireAdminPermission('users.suspend')
  @HttpCode(HttpStatus.OK)
  @Post(':userId/sign-out')
  signOut(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(adminUserActionBodySchema)) body: AdminUserActionInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminUserActionResponse> {
    return this.users.signOut(actorOf(admin), userId, body);
  }
}

function actorOf(admin: AdminPrincipal): UsersActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
