import type { ConfigService } from '@nestjs/config';
import { createAiProviderFromConfig } from '@habit/ai';
import { describe, expect, it } from 'vitest';
import { validateEnv, type BaseEnv } from '../../config/env.js';
import { AiController } from './ai.controller.js';
import { aiConfigFromEnv } from './ai.providers.js';
import { aiStatusSchema } from './ai.schemas.js';

const SENTINEL = 'sk-unit-SENTINEL-0123456789abcdef';
const required = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://x:6379',
};

/** A ConfigService over a validated env, as `ConfigModule` provides it. */
function configOf(raw: Record<string, string>): ConfigService<BaseEnv, true> {
  const env = validateEnv({ ...required, ...raw }) as unknown as Record<string, unknown>;
  return { get: (name: string) => env[name] } as unknown as ConfigService<BaseEnv, true>;
}

describe('AI module wiring (ADR-0061)', () => {
  it('swaps the provider through config only', () => {
    const fake = createAiProviderFromConfig(aiConfigFromEnv(configOf({ AI_PROVIDER: 'fake' })));
    const none = createAiProviderFromConfig(aiConfigFromEnv(configOf({ AI_PROVIDER: 'none' })));
    const production = createAiProviderFromConfig(
      aiConfigFromEnv(configOf({ NODE_ENV: 'production' })),
    );
    expect([fake.name, none.name, production.name]).toEqual(['fake', 'none', 'none']);
  });

  it('GET /ai/status returns exactly enabled + provider, never the key', () => {
    for (const AI_PROVIDER of ['fake', 'none']) {
      const config = aiConfigFromEnv(configOf({ AI_PROVIDER, AI_API_KEY: SENTINEL }));
      const body = new AiController(
        createAiProviderFromConfig(config),
        undefined as never,
      ).status();
      expect(body).toEqual({ enabled: AI_PROVIDER === 'fake', provider: AI_PROVIDER });
      expect(aiStatusSchema.parse(body)).toEqual(body);
      expect(JSON.stringify(body)).not.toContain(SENTINEL);
      expect(JSON.stringify(config)).not.toContain(SENTINEL);
    }
  });
});
