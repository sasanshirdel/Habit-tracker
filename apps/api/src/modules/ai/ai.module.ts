import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/index.js';
import { GoalsModule } from '../goals/index.js';
import { HabitsModule } from '../habits/index.js';
import { PlannerModule } from '../planner/index.js';
import { TasksModule } from '../tasks/index.js';
import { AiDataExportContributor } from './ai-data-export.contributor.js';
import { AiCoachController } from './ai-coach.controller.js';
import { AiCoachDataLoader } from './ai-coach-data.js';
import { AiCoachService } from './ai-coach.service.js';
import { AiController } from './ai.controller.js';
import { AiPlanningController } from './ai-planning.controller.js';
import { AiPlanningService } from './ai-planning.service.js';
import { AiPromptService } from './ai-prompts.service.js';
import { AiGateway } from './ai-gateway.js';
import { AiRuntimeSettingsService } from './ai-runtime-settings.js';
import { AiToolActionsController } from './ai-tool-actions.controller.js';
import { AiToolActionsService } from './ai-tool-actions.service.js';
import {
  AI_CONFIG,
  AI_PROVIDER,
  AI_RATE_LIMIT_STORE,
  AI_USAGE_POLICY,
  aiProviders,
} from './ai.providers.js';

/**
 * AI feature module (backlog P7-01, ADR-0061): the configured `AiProvider` (from `@habit/ai`,
 * selected by `AI_PROVIDER`), prompt versioning over `ai_prompt_versions`, and `GET /ai/status`.
 * P7-02 (ADR-0062): `AiGateway` — the only way features call AI (budget kill switch, per-user
 * rate limit, quota reservation, usage ledger and cost) — `GET /ai/usage`, and the `ai` export
 * section. Later AI features (P7-03…) import this module and inject `AiGateway`.
 * P7-03 (ADR-0063): the AI coach — opt-in and source toggles (`ai_settings`), conversations and
 * messages, the context builder and `GET /ai/context-preview`.
 * P7-04 (ADR-0064): controlled AI tools — the allowlisted tool registry (over the tasks, habits,
 * planner and goals services), `ai_tool_actions` proposals and `/ai/tool-actions…` confirm/reject.
 * P7-06 (ADR-0066): AI goal breakdown and weekly planning — `ai_plan_drafts` the user reviews and
 * applies once (`/ai/goals/{goalId}/breakdown`, `/ai/planning/week`, `/ai/plan-drafts/…`).
 * P9-02 (ADR-0075): the routes that call the AI require the `ai.coach` entitlement, and the
 * monthly quota limits come from the user's plan (`BillingModule`).
 * P10-09 (ADR-0096): `AiRuntimeSettingsService` — the super-admin's runtime overrides (provider
 * off, model, global limits, rate, budget), read by `AiGateway` on every call.
 */
@Module({
  imports: [TasksModule, HabitsModule, PlannerModule, GoalsModule, BillingModule],
  controllers: [AiController, AiCoachController, AiToolActionsController, AiPlanningController],
  providers: [
    ...aiProviders,
    AiPromptService,
    AiDataExportContributor,
    AiCoachDataLoader,
    AiCoachService,
    AiToolActionsService,
    AiPlanningService,
  ],
  exports: [
    AI_CONFIG,
    AI_PROVIDER,
    AI_USAGE_POLICY,
    AI_RATE_LIMIT_STORE,
    AiGateway,
    AiPromptService,
    AiRuntimeSettingsService,
  ],
})
export class AiModule {}
