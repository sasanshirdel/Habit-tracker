import { Module } from '@nestjs/common';
import { AiDataExportContributor } from './ai-data-export.contributor.js';
import { AiController } from './ai.controller.js';
import { AiPromptService } from './ai-prompts.service.js';
import { AiGateway } from './ai-gateway.js';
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
 */
@Module({
  controllers: [AiController],
  providers: [...aiProviders, AiPromptService, AiDataExportContributor],
  exports: [
    AI_CONFIG,
    AI_PROVIDER,
    AI_USAGE_POLICY,
    AI_RATE_LIMIT_STORE,
    AiGateway,
    AiPromptService,
  ],
})
export class AiModule {}
