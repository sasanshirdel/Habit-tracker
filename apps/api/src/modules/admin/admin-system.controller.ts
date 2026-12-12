import { Body, Get, Param, Put } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminMaintenanceBodySchema,
  adminSystemModuleBodySchema,
  adminSystemModuleParamSchema,
  type AdminMaintenanceInput,
  type AdminMaintenanceResponse,
  type AdminSystemModuleInput,
  type AdminSystemModuleResponse,
  type AdminSystemModulesResponse,
} from './admin-system.schemas.js';
import { AdminSystemService, type SystemActor } from './admin-system.service.js';

/**
 * Module switches and maintenance mode under `/api/v1/admin/system` (backlog P10-12 part 1,
 * ADR-0091). Not in the OpenAPI document (ADR-0005). Reads need `system.read`; writes need
 * `system.flags.write` / `system.maintenance.write`, both with a fresh step-up (catalogue), and are
 * audited with before / after in the same transaction.
 *
 * - `GET modules` — every registry module: core (locked on) or optional, its state and default.
 * - `PUT modules/:key` `{ enabled }` — switch an optional module; a core module → 409
 *   `SYSTEM_MODULE_LOCKED`; an unknown key → 400.
 * - `GET maintenance` / `PUT maintenance` `{ enabled, message?: { en?, fa? }, retryAfterSeconds? }`.
 */
@AdminController('system')
export class AdminSystemController {
  constructor(private readonly system: AdminSystemService) {}

  @RequireAdminPermission('system.read')
  @Get('modules')
  async modules(): Promise<AdminSystemModulesResponse> {
    return { items: await this.system.modules() };
  }

  @RequireAdminPermission('system.flags.write')
  @Put('modules/:key')
  async setModule(
    @Param('key', new ZodValidationPipe(adminSystemModuleParamSchema)) key: string,
    @Body(new ZodValidationPipe(adminSystemModuleBodySchema)) body: AdminSystemModuleInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminSystemModuleResponse> {
    return this.system.setModule(actorOf(admin), key, body.enabled);
  }

  @RequireAdminPermission('system.read')
  @Get('maintenance')
  async maintenance(): Promise<AdminMaintenanceResponse> {
    return this.system.maintenance();
  }

  @RequireAdminPermission('system.maintenance.write')
  @Put('maintenance')
  async setMaintenance(
    @Body(new ZodValidationPipe(adminMaintenanceBodySchema)) body: AdminMaintenanceInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminMaintenanceResponse> {
    return this.system.setMaintenance(actorOf(admin), body);
  }
}

function actorOf(admin: AdminPrincipal): SystemActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
