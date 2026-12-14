import { Logger, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createAiProviderFromConfig,
  resolveAiConfig,
  resolveAiUsagePolicy,
  type AiUsagePolicy,
  type AiCallEvent,
  type AiConfig,
  type AiLogger,
  type AiProvider,
} from '@habit/ai';
import type { BaseEnv } from '../../config/env.js';
import { RedisRateLimitStore, type RateLimitStore } from '../../rate-limit/index.js';
import { EntitlementService } from '../billing/index.js';
import { AiGateway } from './ai-gateway.js';
import { AiRuntimeSettingsService } from './ai-runtime-settings.js';
import { AiUsageStore } from './ai-usage.store.js';

/** Injection tokens of the AI layer (ADR-0061). Inject `AI_PROVIDER`; never an adapter. */
export const AI_CONFIG = Symbol('AI_CONFIG');
export const AI_PROVIDER = Symbol('AI_PROVIDER');
/** The usage policy (quotas, rate, budget, prices) from env (P7-02, ADR-0062). */
export const AI_USAGE_POLICY = Symbol('AI_USAGE_POLICY');
/** Redis counters for the per-user AI rate limit (shared across processes). */
export const AI_RATE_LIMIT_STORE = Symbol('AI_RATE_LIMIT_STORE');

/** The validated environment's AI settings → the effective config (key stays wrapped). */
export function aiConfigFromEnv(config: ConfigService<BaseEnv, true>): AiConfig {
  return resolveAiConfig({
    NODE_ENV: config.get('NODE_ENV', { infer: true }),
    AI_PROVIDER: config.get('AI_PROVIDER', { infer: true }),
    AI_MODEL: config.get('AI_MODEL', { infer: true }),
    AI_MODEL_OPTIONS: config.get('AI_MODEL_OPTIONS', { infer: true }),
    AI_TIMEOUT_MS: config.get('AI_TIMEOUT_MS', { infer: true }),
    AI_MAX_RETRIES: config.get('AI_MAX_RETRIES', { infer: true }),
    AI_REPAIR_INVALID_OUTPUT: config.get('AI_REPAIR_INVALID_OUTPUT', { infer: true }),
    AI_API_KEY: config.get('AI_API_KEY', { infer: true }),
  });
}

/** The validated environment's usage settings → the effective policy. */
export function aiUsagePolicyFromEnv(config: ConfigService<BaseEnv, true>): AiUsagePolicy {
  const get = <K extends keyof BaseEnv>(name: K) => config.get(name, { infer: true }) as BaseEnv[K];
  return resolveAiUsagePolicy({
    AI_QUOTA_DAILY_REQUESTS: get('AI_QUOTA_DAILY_REQUESTS'),
    AI_QUOTA_DAILY_TOKENS: get('AI_QUOTA_DAILY_TOKENS'),
    AI_QUOTA_MONTHLY_REQUESTS: get('AI_QUOTA_MONTHLY_REQUESTS'),
    AI_QUOTA_MONTHLY_TOKENS: get('AI_QUOTA_MONTHLY_TOKENS'),
    AI_RATE_LIMIT_PER_MINUTE: get('AI_RATE_LIMIT_PER_MINUTE'),
    AI_RESERVE_TOKENS: get('AI_RESERVE_TOKENS'),
    AI_BUDGET_MONTHLY_MICROS: get('AI_BUDGET_MONTHLY_MICROS'),
    AI_COST_CURRENCY: get('AI_COST_CURRENCY'),
    AI_PRICE_INPUT_MICROS_PER_MTOK: get('AI_PRICE_INPUT_MICROS_PER_MTOK'),
    AI_PRICE_OUTPUT_MICROS_PER_MTOK: get('AI_PRICE_OUTPUT_MICROS_PER_MTOK'),
  });
}

/**
 * One JSON log line per provider request — metadata only (provider, model, purpose, attempt,
 * outcome, error code, latency, token counts, backoff). Prompt text, model output, tool
 * arguments and keys never reach the log: `AiCallEvent` has no field that could hold them.
 */
export class NestAiLogger implements AiLogger {
  private readonly logger = new Logger('Ai');

  call(event: AiCallEvent): void {
    const line = { msg: event.outcome === 'ok' ? 'ai call' : 'ai call failed', ...event };
    if (event.outcome === 'ok') this.logger.debug(line);
    else this.logger.warn(line);
  }
}

export const aiProviders: Provider[] = [
  {
    provide: AI_CONFIG,
    inject: [ConfigService],
    useFactory: aiConfigFromEnv,
  },
  {
    provide: AI_PROVIDER,
    inject: [AI_CONFIG],
    useFactory: (config: AiConfig): AiProvider =>
      createAiProviderFromConfig(config, { logger: new NestAiLogger() }),
  },
  {
    provide: AI_USAGE_POLICY,
    inject: [ConfigService],
    useFactory: aiUsagePolicyFromEnv,
  },
  { provide: AI_RATE_LIMIT_STORE, useClass: RedisRateLimitStore },
  AiUsageStore,
  AiRuntimeSettingsService,
  {
    provide: AiGateway,
    inject: [
      AI_PROVIDER,
      AI_CONFIG,
      AiUsageStore,
      AI_RATE_LIMIT_STORE,
      AI_USAGE_POLICY,
      EntitlementService,
      AiRuntimeSettingsService,
    ],
    useFactory: (
      provider: AiProvider,
      config: AiConfig,
      store: AiUsageStore,
      rateLimit: RateLimitStore,
      policy: AiUsagePolicy,
      entitlements: EntitlementService,
      runtime: AiRuntimeSettingsService,
    ): AiGateway =>
      new AiGateway({
        provider,
        store,
        rateLimit,
        policy,
        // P10-09 (ADR-0096): the admin's runtime overrides, read on every call.
        runtime,
        modelOptions: config.modelOptions,
        // P9-02 (ADR-0075): monthly limits come from the user's plan.
        planLimits: async (userId) => {
          const plan = await entitlements.resolve(userId);
          return {
            monthlyRequests: plan.limit('ai.monthly_requests'),
            monthlyTokens: plan.limit('ai.monthly_tokens'),
          };
        },
      }),
  },
];
