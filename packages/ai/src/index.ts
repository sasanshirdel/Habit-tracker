/**
 * `@habit/ai` (backlog P7-01, ADR-0061): the server-only, provider-agnostic AI layer. No vendor
 * SDK and no network code — the only adapters are the deterministic `fake` and the disabled
 * `none`. The web app may not import this package (architecture rule `serverOnlyPackages`).
 */
export { AI_ERROR_CODES, AiError, isAiError } from './errors.js';
export type { AiErrorCode, AiErrorDetails, AiErrorOptions } from './errors.js';
export { AiSecret, envSecretSource } from './secret.js';
export type { AiSecretSource } from './secret.js';
export type * from './types.js';
export { AI_NAME_PATTERN, defineTool, jsonSchemaOf, toolSpec, validateToolCalls } from './tools.js';
export {
  backoffDelay,
  createAiProvider,
  DEFAULT_AI_POLICY,
  REPAIR_INSTRUCTION,
  systemClock,
} from './provider.js';
export type { AiClock, AiPolicy, AiProviderDeps } from './provider.js';
export {
  FAKE_MODEL,
  FakeAiAdapter,
  FAKE_INVALID_OUTPUT_MARKER,
  fakeCoachReply,
  fakeGoalBreakdown,
  fakeToolCallsFor,
  fakeWeeklyPlan,
  sampleFromJsonSchema,
} from './adapters/fake.js';
export type { FakeAiAdapterOptions, FakeReply } from './adapters/fake.js';
export { NoneAiAdapter } from './adapters/none.js';
export {
  AI_ADAPTERS,
  AI_PROVIDER_IDS,
  AiConfigError,
  aiEnvSchema,
  aiEnvShape,
  createAiProviderFromConfig,
  resolveAiConfig,
} from './config.js';
export type { AiAdapterFactory, AiConfig, AiEnv, AiProviderId } from './config.js';
export {
  AiPromptError,
  PROMPT_KEY_MAX,
  PROMPT_KEY_PATTERN,
  PROMPT_TEMPLATE_MAX,
  renderPrompt,
  templateVariables,
} from './prompt.js';
export type { PromptErrorCode, PromptVariables } from './prompt.js';
export {
  AI_FEATURES,
  AI_PRICE_TABLE,
  AI_USAGE_STATUSES,
  AiUsageConfigError,
  aiUsageEnvSchema,
  aiUsageEnvShape,
  costMicros,
  MICROS_PER_UNIT,
  priceFor,
  resolveAiUsagePolicy,
} from './usage.js';
export type {
  AiFeature,
  AiModelPrice,
  AiQuotaLimits,
  AiUsageEnv,
  AiUsagePolicy,
  AiUsageStatus,
} from './usage.js';
