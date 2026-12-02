import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiPromptService } from './ai-prompts.service.js';
import { AI_CONFIG, AI_PROVIDER, aiProviders } from './ai.providers.js';

/**
 * AI feature module (backlog P7-01, ADR-0061): the configured `AiProvider` (from `@habit/ai`,
 * selected by `AI_PROVIDER`), prompt versioning over `ai_prompt_versions`, and `GET /ai/status`.
 * Later AI features (P7-02…) import this module and inject `AI_PROVIDER` / `AiPromptService`.
 */
@Module({
  controllers: [AiController],
  providers: [...aiProviders, AiPromptService],
  exports: [AI_CONFIG, AI_PROVIDER, AiPromptService],
})
export class AiModule {}
