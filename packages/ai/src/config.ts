import { z } from 'zod';
import { FAKE_MODEL, FakeAiAdapter } from './adapters/fake.js';
import { NoneAiAdapter } from './adapters/none.js';
import { createAiProvider, type AiProviderDeps } from './provider.js';
import { AiSecret, envSecretSource, type AiSecretSource } from './secret.js';
import type { AiAdapter, AiProvider } from './types.js';

/**
 * AI configuration (ADR-0061 §4–§5). Read from the **server** environment only (API and worker);
 * the web app never sees these variables (they carry no `NEXT_PUBLIC_` prefix and `@habit/web`
 * may not import this package — architecture rule, `serverOnlyPackages`).
 *
 * Adding a real provider = one adapter + one id here + its factory in {@link AI_ADAPTERS}, behind
 * an owner decision (ROADMAP #51) and a privacy review.
 */
export const AI_PROVIDER_IDS = ['none', 'fake'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** Spread into a process's env schema (`baseEnvSchema` in the API). Never echoes values. */
export const aiEnvShape = {
  // `none` (production default): AI off, every call → AI_UNAVAILABLE. `fake` (default outside
  // production): deterministic in-process answers, no network. Refused in production.
  AI_PROVIDER: z.preprocess(emptyToUndefined, z.enum(AI_PROVIDER_IDS).optional()),
  // Model id or alias passed to the provider. Unset → the provider's default (`fake-1`).
  AI_MODEL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, 'letters, digits, ".", "_", ":", "/", "-"')
      .optional(),
  ),
  // P10-09 (ADR-0096): further models the super-admin may select at runtime (comma-separated, same
  // syntax as AI_MODEL, at most 20). The effective AI_MODEL is always an option; ignored with `none`.
  AI_MODEL_OPTIONS: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .max(2_000)
      .transform((value) =>
        value
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part !== ''),
      )
      .pipe(
        z
          .array(
            z
              .string()
              .max(128)
              .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, 'letters, digits, ".", "_", ":", "/", "-"'),
          )
          .max(20),
      )
      .optional(),
  ),
  // Per-attempt timeout of one provider request.
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  // Retries after the first attempt, for transient errors only (timeout, rate limit, 5xx).
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  // Structured output: one extra "repair" request when the model returns invalid JSON.
  AI_REPAIR_INVALID_OUTPUT: z.stringbool().default(false),
  // Provider key. Server-side only, wrapped at once so it never serialises. Unused by `none`
  // and `fake`. A secret manager can replace this variable later (AiSecretSource).
  AI_API_KEY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .max(4096)
      .optional()
      .transform((value) => (value === undefined ? undefined : new AiSecret(value))),
  ),
};

export const aiEnvSchema = z.object(aiEnvShape);
export type AiEnv = z.output<typeof aiEnvSchema>;

export interface AiConfig {
  readonly provider: AiProviderId;
  readonly model: string | null;
  /**
   * Models an admin may select at runtime (ADR-0096): the effective `model` first, then
   * `AI_MODEL_OPTIONS` without duplicates. Empty when the provider has no model (`none`).
   */
  readonly modelOptions: readonly string[];
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly repairInvalidOutput: boolean;
  readonly secrets: AiSecretSource;
}

/** Startup configuration error; names settings only, never values. */
export class AiConfigError extends Error {
  override readonly name = 'AiConfigError';
}

/**
 * Resolves the effective configuration: `AI_PROVIDER` defaults to `none` with
 * `NODE_ENV=production` and to `fake` otherwise; the fake provider is refused in production so a
 * deployment can never answer users with canned text.
 */
export function resolveAiConfig(
  env: AiEnv & { readonly NODE_ENV: 'development' | 'test' | 'production' },
): AiConfig {
  const production = env.NODE_ENV === 'production';
  const provider: AiProviderId = env.AI_PROVIDER ?? (production ? 'none' : 'fake');
  if (production && provider === 'fake') {
    throw new AiConfigError(
      'AI_PROVIDER=fake is not allowed with NODE_ENV=production (use none until a provider is chosen).',
    );
  }
  const model =
    provider === 'none' ? null : (env.AI_MODEL ?? (provider === 'fake' ? FAKE_MODEL : null));
  const modelOptions = Object.freeze(
    model === null ? [] : [...new Set([model, ...(env.AI_MODEL_OPTIONS ?? [])])],
  );
  return Object.freeze({
    provider,
    model,
    modelOptions,
    timeoutMs: env.AI_TIMEOUT_MS,
    maxRetries: env.AI_MAX_RETRIES,
    repairInvalidOutput: env.AI_REPAIR_INVALID_OUTPUT,
    secrets: envSecretSource(env.AI_API_KEY),
    // A config object may end up in a log by accident: show the shape, never the key.
    toJSON: () => ({
      provider,
      model,
      modelOptions,
      timeoutMs: env.AI_TIMEOUT_MS,
      maxRetries: env.AI_MAX_RETRIES,
      repairInvalidOutput: env.AI_REPAIR_INVALID_OUTPUT,
      apiKey: env.AI_API_KEY === undefined ? 'unset' : '[redacted]',
    }),
  });
}

export type AiAdapterFactory = (config: AiConfig) => AiAdapter;

/** The provider registry: config id → adapter factory. */
export const AI_ADAPTERS: Readonly<Record<AiProviderId, AiAdapterFactory>> = Object.freeze({
  none: () => new NoneAiAdapter(),
  fake: (config: AiConfig) => new FakeAiAdapter(config.model ? { model: config.model } : {}),
});

/** Builds the configured provider; swapping providers is a config change only. */
export function createAiProviderFromConfig(
  config: AiConfig,
  deps: AiProviderDeps = {},
  adapters: Readonly<Record<string, AiAdapterFactory>> = AI_ADAPTERS,
): AiProvider {
  const factory = adapters[config.provider];
  if (!factory) throw new AiConfigError(`No AI adapter is registered for AI_PROVIDER.`);
  return createAiProvider(
    factory(config),
    {
      model: config.model,
      policy: {
        timeoutMs: config.timeoutMs,
        maxRetries: config.maxRetries,
        repairInvalidOutput: config.repairInvalidOutput,
      },
    },
    deps,
  );
}
