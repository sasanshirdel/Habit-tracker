/**
 * Public surface of the AI feature module (ADR-0006: other code imports only this file).
 *
 * P7-01 (ADR-0061): the configured provider (`AI_PROVIDER` token; `none` or `fake` until the
 * owner chooses a vendor — ROADMAP #51), its config (`AI_CONFIG`), prompt versioning
 * (`AiPromptService`, table `ai_prompt_versions`) and `GET /ai/status`.
 */
export { AiModule } from './ai.module.js';
export { AI_CONFIG, AI_PROVIDER, aiConfigFromEnv, NestAiLogger } from './ai.providers.js';
export {
  AiPromptService,
  type AiPromptVersionRecord,
  type NewAiPromptVersion,
  type RenderedPrompt,
} from './ai-prompts.service.js';
export { aiStatusSchema } from './ai.schemas.js';
