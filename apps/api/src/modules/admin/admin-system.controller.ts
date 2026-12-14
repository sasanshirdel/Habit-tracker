import { Body, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import type { QueueName } from '../../queue/index.js';
import { SYSTEM_ERROR_RETENTION_DAYS, SystemErrorEventsService } from '../system/index.js';
import { AdminController } from './admin-controller.decorator.js';
import { AdminJobsService } from './admin-jobs.service.js';
import {
  adminFailedJobsQuerySchema,
  adminJobIdParamSchema,
  adminQueueParamSchema,
  adminSystemErrorsQuerySchema,
  type AdminFailedJobsQuery,
  type AdminFailedJobsResponse,
  type AdminJobRetryResponse,
  type AdminQueuesResponse,
  type AdminSystemErrorsQuery,
  type AdminSystemErrorsResponse,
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
 *
 * Part 2 (ADR-0093) — background jobs and server errors:
 * - `GET jobs` — per-queue counts (waiting, active, delayed, failed, completed) and
 *   whether the queue is paused (`system.read`).
 * - `GET jobs/:queue/failed?limit` — latest failed jobs: name, attempts, times, redacted reason,
 *   payload key names only (`system.read`).
 * - `POST jobs/:queue/failed/:jobId/retry` — retry one failed job; idempotent; audited
 *   (`system.jobs.write`, step-up).
 * - `GET errors?hours&limit` — unexpected server errors grouped by route / code / error class, and
 *   the latest ones; identifiers only, at most 30 days (`system.read`).
 */
@AdminController('system')
export class AdminSystemController {
  constructor(
    private readonly system: AdminSystemService,
    private readonly jobs: AdminJobsService,
    private readonly errors: SystemErrorEventsService,
  ) {}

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

  @RequireAdminPermission('system.read')
  @Get('jobs')
  async queues(): Promise<AdminQueuesResponse> {
    return this.jobs.queues();
  }

  @RequireAdminPermission('system.read')
  @Get('jobs/:queue/failed')
  async failedJobs(
    @Param('queue', new ZodValidationPipe(adminQueueParamSchema)) queue: string,
    @Query(new ZodValidationPipe(adminFailedJobsQuerySchema)) query: AdminFailedJobsQuery,
  ): Promise<AdminFailedJobsResponse> {
    return { queue, items: await this.jobs.failed(queue as QueueName, query.limit) };
  }

  @RequireAdminPermission('system.jobs.write')
  @Post('jobs/:queue/failed/:jobId/retry')
  @HttpCode(200)
  async retryJob(
    @Param('queue', new ZodValidationPipe(adminQueueParamSchema)) queue: string,
    @Param('jobId', new ZodValidationPipe(adminJobIdParamSchema)) jobId: string,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminJobRetryResponse> {
    return this.jobs.retry(actorOf(admin), queue as QueueName, jobId);
  }

  @RequireAdminPermission('system.read')
  @Get('errors')
  async serverErrors(
    @Query(new ZodValidationPipe(adminSystemErrorsQuerySchema)) query: AdminSystemErrorsQuery,
  ): Promise<AdminSystemErrorsResponse> {
    const [{ total, groups }, recent] = await Promise.all([
      this.errors.groups(query.hours),
      this.errors.recent(query.limit),
    ]);
    return {
      hours: query.hours,
      retentionDays: SYSTEM_ERROR_RETENTION_DAYS,
      total,
      groups,
      recent,
    };
  }
}

function actorOf(admin: AdminPrincipal): SystemActor {
  return { adminId: admin.adminId, sessionId: admin.sessionId, role: admin.role };
}
