import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FakeAiAdapter } from './adapters/fake.js';
import {
  AI_ADAPTERS,
  AiConfigError,
  aiEnvSchema,
  createAiProviderFromConfig,
  resolveAiConfig,
  type AiAdapterFactory,
} from './config.js';
import { AiSecret } from './secret.js';

const SENTINEL = 'sk-test-SENTINEL-never-leaks-0123456789';
type NodeEnv = 'development' | 'test' | 'production';
const configOf = (raw: Record<string, string>, NODE_ENV: NodeEnv = 'test') =>
  resolveAiConfig({ ...aiEnvSchema.parse(raw), NODE_ENV });

describe('AI configuration', () => {
  it('defaults: fake outside production, none in production', () => {
    expect(configOf({}, 'development')).toMatchObject({ provider: 'fake', model: 'fake-1' });
    expect(configOf({}, 'test')).toMatchObject({ provider: 'fake', model: 'fake-1' });
    expect(configOf({}, 'production')).toMatchObject({ provider: 'none', model: null });
    expect(configOf({})).toMatchObject({
      timeoutMs: 30_000,
      maxRetries: 2,
      repairInvalidOutput: false,
    });
  });

  it('reads every setting', () => {
    const config = configOf({
      AI_PROVIDER: 'fake',
      AI_MODEL: 'fake-large',
      AI_TIMEOUT_MS: '5000',
      AI_MAX_RETRIES: '0',
      AI_REPAIR_INVALID_OUTPUT: 'true',
    });
    expect(config).toMatchObject({
      provider: 'fake',
      model: 'fake-large',
      timeoutMs: 5_000,
      maxRetries: 0,
      repairInvalidOutput: true,
    });
  });

  it('empty values count as unset', () => {
    expect(
      configOf({ AI_PROVIDER: '', AI_MODEL: ' ', AI_API_KEY: '' }, 'production').provider,
    ).toBe('none');
  });

  it.each([
    [{ AI_PROVIDER: 'openai' }, 'AI_PROVIDER'],
    [{ AI_TIMEOUT_MS: '10' }, 'AI_TIMEOUT_MS'],
    [{ AI_TIMEOUT_MS: '999999' }, 'AI_TIMEOUT_MS'],
    [{ AI_MAX_RETRIES: '6' }, 'AI_MAX_RETRIES'],
    [{ AI_MODEL: 'bad model!' }, 'AI_MODEL'],
    [{ AI_REPAIR_INVALID_OUTPUT: 'maybe' }, 'AI_REPAIR_INVALID_OUTPUT'],
    [{ AI_MODEL_OPTIONS: 'fake-2,bad model!' }, 'AI_MODEL_OPTIONS'],
    [
      { AI_MODEL_OPTIONS: Array.from({ length: 21 }, (_, i) => `m${i}`).join(',') },
      'AI_MODEL_OPTIONS',
    ],
  ])('rejects %o', (raw, key) => {
    const result = aiEnvSchema.safeParse(raw);
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path[0])).toContain(key);
  });

  it('model options (ADR-0096): the configured model first, no duplicates, none without a model', () => {
    expect(configOf({}).modelOptions).toEqual(['fake-1']);
    expect(
      configOf({ AI_MODEL: 'fake-large', AI_MODEL_OPTIONS: ' fake-1 , fake-large,,fake-2 ' })
        .modelOptions,
    ).toEqual(['fake-large', 'fake-1', 'fake-2']);
    expect(configOf({ AI_MODEL_OPTIONS: 'fake-2' }, 'production').modelOptions).toEqual([]);
    expect(JSON.parse(JSON.stringify(configOf({ AI_MODEL_OPTIONS: 'fake-2' })))).toMatchObject({
      modelOptions: ['fake-1', 'fake-2'],
    });
  });

  it('refuses the fake provider in production', () => {
    expect(() => configOf({ AI_PROVIDER: 'fake' }, 'production')).toThrow(AiConfigError);
  });

  it('the key is wrapped at once and never serialises', async () => {
    const env = aiEnvSchema.parse({ AI_API_KEY: SENTINEL });
    expect(env.AI_API_KEY).toBeInstanceOf(AiSecret);
    const config = resolveAiConfig({ ...env, NODE_ENV: 'test' });
    for (const text of [
      JSON.stringify(env),
      JSON.stringify(config),
      String(env.AI_API_KEY),
      `${env.AI_API_KEY}`,
      inspect(env, { depth: 5 }),
      inspect(config, { depth: 5 }),
      JSON.stringify(Object.entries(env.AI_API_KEY!)),
    ]) {
      expect(text).not.toContain(SENTINEL);
    }
    expect(JSON.stringify(config)).toContain('"apiKey":"[redacted]"');
    expect((await config.secrets())!.reveal()).toBe(SENTINEL);
  });

  it('a validation error never echoes the key', () => {
    const result = aiEnvSchema.safeParse({ AI_API_KEY: SENTINEL.repeat(200) });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error!.issues)).not.toContain('SENTINEL');
  });
});

describe('provider registry: providers are swappable by config', () => {
  it('the same code gets a different provider when only the config changes', async () => {
    const fake = createAiProviderFromConfig(configOf({ AI_PROVIDER: 'fake' }));
    const none = createAiProviderFromConfig(configOf({ AI_PROVIDER: 'none' }));
    expect([fake.name, fake.enabled, fake.model]).toEqual(['fake', true, 'fake-1']);
    expect([none.name, none.enabled, none.model]).toEqual(['none', false, null]);
    const messages = [{ role: 'user', content: 'hello' }] as const;
    await expect(fake.chat(messages)).resolves.toMatchObject({ provider: 'fake' });
    await expect(none.chat(messages)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
  });

  it('the configured model and policy reach the provider', async () => {
    const provider = createAiProviderFromConfig(configOf({ AI_MODEL: 'fake-mini' }));
    expect((await provider.chat([{ role: 'user', content: 'x' }])).model).toBe('fake-mini');
  });

  it('a new adapter plugs in through the registry, not through callers', async () => {
    const seen: string[] = [];
    const custom: AiAdapterFactory = (config) => {
      seen.push(config.provider);
      return Object.assign(new FakeAiAdapter({ replies: [{ text: 'custom' }] }), { name: 'fake' });
    };
    const provider = createAiProviderFromConfig(configOf({}), {}, { ...AI_ADAPTERS, fake: custom });
    expect((await provider.chat([{ role: 'user', content: 'x' }])).text).toBe('custom');
    expect(seen).toEqual(['fake']);
  });

  it('an id without a registered adapter fails fast', () => {
    expect(() => createAiProviderFromConfig(configOf({}), {}, { none: AI_ADAPTERS.none })).toThrow(
      AiConfigError,
    );
  });
});
