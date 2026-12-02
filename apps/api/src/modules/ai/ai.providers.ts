import { Logger, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createAiProviderFromConfig,
  resolveAiConfig,
  type AiCallEvent,
  type AiConfig,
  type AiLogger,
  type AiProvider,
} from '@habit/ai';
import type { BaseEnv } from '../../config/env.js';

/** Injection tokens of the AI layer (ADR-0061). Inject `AI_PROVIDER`; never an adapter. */
export const AI_CONFIG = Symbol('AI_CONFIG');
export const AI_PROVIDER = Symbol('AI_PROVIDER');

/** The validated environment's AI settings → the effective config (key stays wrapped). */
export function aiConfigFromEnv(config: ConfigService<BaseEnv, true>): AiConfig {
  return resolveAiConfig({
    NODE_ENV: config.get('NODE_ENV', { infer: true }),
    AI_PROVIDER: config.get('AI_PROVIDER', { infer: true }),
    AI_MODEL: config.get('AI_MODEL', { infer: true }),
    AI_TIMEOUT_MS: config.get('AI_TIMEOUT_MS', { infer: true }),
    AI_MAX_RETRIES: config.get('AI_MAX_RETRIES', { infer: true }),
    AI_REPAIR_INVALID_OUTPUT: config.get('AI_REPAIR_INVALID_OUTPUT', { infer: true }),
    AI_API_KEY: config.get('AI_API_KEY', { infer: true }),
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
];
