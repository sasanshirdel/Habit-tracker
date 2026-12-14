/**
 * Public surface of the AI feature module (ADR-0006: other code imports only this file).
 *
 * P7-01 (ADR-0061): the configured provider (`AI_PROVIDER` token; `none` or `fake` until the
 * owner chooses a vendor — ROADMAP #51), its config (`AI_CONFIG`), prompt versioning
 * (`AiPromptService`, table `ai_prompt_versions`) and `GET /ai/status`.
 * P7-02 (ADR-0062): `AiGateway` (quotas, rate limit, budget, usage ledger, cost), `GET /ai/usage`.
 * P7-03 (ADR-0063): the AI coach (`AiCoachService`, context builder, `/ai/settings`,
 * `/ai/context-preview`, `/ai/conversations…`).
 * P7-04 (ADR-0064): controlled AI tools (`AiToolActionsService`, `AI_TOOL_REGISTRY`,
 * `/ai/tool-actions…`).
 * P10-09 (ADR-0096): runtime overrides of the super-admin (`AiRuntimeSettingsService`, table
 * `ai_runtime_settings`), applied by `AiGateway` on every call.
 */
export { AiModule } from './ai.module.js';
export {
  AI_CONFIG,
  AI_PROVIDER,
  AI_RATE_LIMIT_STORE,
  AI_USAGE_POLICY,
  aiConfigFromEnv,
  aiUsagePolicyFromEnv,
  NestAiLogger,
} from './ai.providers.js';
export {
  AI_RATE_WINDOW_MS,
  AiGateway,
  LogAiUsageSink,
  type AiGatewayDeps,
  type AiRunContext,
  type AiUsageEvent,
  type AiUsageSink,
} from './ai-gateway.js';
export { AiUsageStore } from './ai-usage.store.js';
export {
  AiRuntimeSettingsService,
  effectiveAiSettings,
  NO_AI_OVERRIDES,
  overridesOf,
  providerWithModel,
  type AiEffectiveSettings,
  type AiRuntimeOverrides,
  type AiRuntimeSource,
} from './ai-runtime-settings.js';
export { aiUsagePeriods, type AiUsagePeriods } from './ai-usage.periods.js';
export {
  AiPromptService,
  type AiPromptVersionRecord,
  type NewAiPromptVersion,
  type RenderedPrompt,
} from './ai-prompts.service.js';
export { aiStatusSchema, aiUsageSchema } from './ai.schemas.js';
export { AiCoachService, COACH_PROMPT_KEYS, coachMessages } from './ai-coach.service.js';
export {
  buildCoachContext,
  cleanText,
  estimateTokens,
  redactPii,
  type CoachContext,
  type CoachContextData,
  type CoachContextInput,
} from './ai-coach-context.js';
export {
  AiToolActionNotFoundError,
  AiToolActionsService,
  AiToolActionStateError,
  errorCodeOf,
  toToolAction,
} from './ai-tool-actions.service.js';
export { AI_TOOL_REGISTRY, faDigits, isAiToolName, offeredTools } from './ai-tools.registry.js';
