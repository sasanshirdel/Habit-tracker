import { Body, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  CurrentAdmin,
  RequireAdminPermission,
  type AdminPrincipal,
} from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { adminUserIdParamSchema } from './admin-billing.schemas.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminAiConfigBodySchema,
  adminAiPromptActivateBodySchema,
  adminAiPromptKeyParamSchema,
  adminAiUsageQuerySchema,
  type AdminAiConfigInput,
  type AdminAiConfigResponse,
  type AdminAiConfigView,
  type AdminAiPromptActivateInput,
  type AdminAiPromptActivateResponse,
  type AdminAiPromptView,
  type AdminAiUsageQuery,
  type AdminAiUsageView,
  type AdminAiUserUsageView,
} from './admin-ai.schemas.js';
import { AdminAiService, type AiActor } from './admin-ai.service.js';
import { roleHasPermission } from './admin-rbac.js';

/**
 * AI management console under `/api/v1/admin/ai` (backlog P10-09 part 1, ADR-0096). Not in the
 * OpenAPI document (ADR-0005). Reads need `ai.read` (Owner, Super Admin, Read-Only Analyst);
 * writes need `ai.config.write` (Owner, Super Admin) with a fresh step-up (catalogue), carry a
 * reason and a `requestKey`, and are audited with before / after in the same transaction.
 *
 * - `GET config` — provider (configured / key configured yes-no / admin switch), model options,
 *   limits, rate, budget (environment, override, effective), plan quotas, kill switch state.
 * - `PUT config` — the whole override set; applies to the next AI call in every process.
 * - `GET usage?days=1|7|30|90` — aggregates only (counts, tokens, cost, errors per day / model /
 *   feature); never a user id or conversation content.
 * - `GET users/:userId/usage?days` — one account's counts by id; needs `users.read` too; audited.
 * - `GET prompts` — prompt versions (metadata, never the template text).
 * - `POST prompts/:key/activate` `{ version, reason, requestKey }` — activate / roll back.
 */
@AdminController('ai')
export class AdminAiController {
  constructor(private readonly ai: AdminAiService) {}

  @RequireAdminPermission('ai.read')
  @Get('config')
  config(): Promise<AdminAiConfigView> {
    return this.ai.configView();
  }

  @RequireAdminPermission('ai.config.write')
  @Put('config')
  setConfig(
    @Body(new ZodValidationPipe(adminAiConfigBodySchema)) body: AdminAiConfigInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminAiConfigResponse> {
    return this.ai.setConfig(actorOf(admin), body);
  }

  @RequireAdminPermission('ai.read')
  @Get('usage')
  usage(
    @Query(new ZodValidationPipe(adminAiUsageQuerySchema)) query: AdminAiUsageQuery,
  ): Promise<AdminAiUsageView> {
    return this.ai.usage(query.days);
  }

  @RequireAdminPermission('ai.read')
  @Get('users/:userId/usage')
  userUsage(
    @Param('userId', new ZodValidationPipe(adminUserIdParamSchema)) userId: string,
    @Query(new ZodValidationPipe(adminAiUsageQuerySchema)) query: AdminAiUsageQuery,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminAiUserUsageView> {
    return this.ai.userUsage(actorOf(admin), userId, query.days);
  }

  @RequireAdminPermission('ai.read')
  @Get('prompts')
  async prompts(): Promise<{ items: AdminAiPromptView[] }> {
    return { items: await this.ai.promptViews() };
  }

  @RequireAdminPermission('ai.config.write')
  @Post('prompts/:key/activate')
  @HttpCode(200)
  activatePrompt(
    @Param('key', new ZodValidationPipe(adminAiPromptKeyParamSchema)) key: string,
    @Body(new ZodValidationPipe(adminAiPromptActivateBodySchema)) body: AdminAiPromptActivateInput,
    @CurrentAdmin() admin: AdminPrincipal,
  ): Promise<AdminAiPromptActivateResponse> {
    return this.ai.activatePrompt(actorOf(admin), key, body);
  }
}

function actorOf(admin: AdminPrincipal): AiActor {
  return {
    adminId: admin.adminId,
    sessionId: admin.sessionId,
    role: admin.role,
    canReadUsers: roleHasPermission(admin.role, 'users.read'),
  };
}
