import { Injectable } from '@nestjs/common';
import type {
  AiChatOptions,
  AiMessage,
  AiProvider,
  AiQuotaLimits,
  AiStructuredOptions,
  AiTool,
  AiUsagePolicy,
} from '@habit/ai';
import type { z } from 'zod';
import { PrismaService } from '../../database/index.js';

/**
 * Runtime AI overrides set by the super-admin (backlog P10-09 part 1, ADR-0096), stored in the
 * singleton `ai_runtime_settings`. `null` = the `AI_*` environment value applies.
 *
 * - `providerEnabled = false` switches the configured provider off; `true` never turns on a
 *   provider the environment does not configure (`none` stays off).
 * - `model` is honoured only while it is one of the server-configured options
 *   (`AiConfig.modelOptions`); otherwise the configured `AI_MODEL` applies.
 */
export interface AiRuntimeOverrides {
  readonly providerEnabled: boolean;
  readonly model: string | null;
  readonly dailyRequests: number | null;
  readonly dailyTokens: number | null;
  readonly monthlyRequests: number | null;
  readonly monthlyTokens: number | null;
  readonly ratePerMinute: number | null;
  readonly budgetMonthlyMicros: number | null;
}

export const NO_AI_OVERRIDES: AiRuntimeOverrides = Object.freeze({
  providerEnabled: true,
  model: null,
  dailyRequests: null,
  dailyTokens: null,
  monthlyRequests: null,
  monthlyTokens: null,
  ratePerMinute: null,
  budgetMonthlyMicros: null,
});

/** Where the gateway reads the overrides from (the database; a stub in unit tests). */
export interface AiRuntimeSource {
  read(): Promise<AiRuntimeOverrides>;
}

/** What the gateway enforces after applying the overrides to the environment. */
export interface AiEffectiveSettings {
  /** The provider is configured and not switched off by an admin. */
  readonly enabled: boolean;
  readonly disabledByAdmin: boolean;
  /** The model calls use (`null` with `none`). */
  readonly model: string | null;
  /** Global per-user limits (a plan's monthly limits still win, ADR-0075). */
  readonly limits: AiQuotaLimits;
  readonly ratePerMinute: number;
  readonly budgetMonthlyMicros: number | null;
}

/** Pure: environment + overrides → the settings the gateway enforces. */
export function effectiveAiSettings(
  provider: Pick<AiProvider, 'enabled' | 'model'>,
  policy: Pick<AiUsagePolicy, 'limits' | 'ratePerMinute' | 'budgetMonthlyMicros'>,
  modelOptions: readonly string[],
  overrides: AiRuntimeOverrides,
): AiEffectiveSettings {
  const disabledByAdmin = provider.enabled && !overrides.providerEnabled;
  const model =
    provider.model !== null && overrides.model !== null && modelOptions.includes(overrides.model)
      ? overrides.model
      : provider.model;
  return {
    enabled: provider.enabled && overrides.providerEnabled,
    disabledByAdmin,
    model,
    limits: {
      dailyRequests: overrides.dailyRequests ?? policy.limits.dailyRequests,
      dailyTokens: overrides.dailyTokens ?? policy.limits.dailyTokens,
      monthlyRequests: overrides.monthlyRequests ?? policy.limits.monthlyRequests,
      monthlyTokens: overrides.monthlyTokens ?? policy.limits.monthlyTokens,
    },
    ratePerMinute: overrides.ratePerMinute ?? policy.ratePerMinute,
    budgetMonthlyMicros: overrides.budgetMonthlyMicros ?? policy.budgetMonthlyMicros,
  };
}

/**
 * The provider with `model` as its default for every call (a call that names its own model keeps
 * it). Same provider, retries, breaker and logger; only the default model changes.
 */
export function providerWithModel(provider: AiProvider, model: string | null): AiProvider {
  if (model === null || model === provider.model) return provider;
  return {
    name: provider.name,
    enabled: provider.enabled,
    model,
    chat<T extends readonly AiTool[] = readonly []>(
      messages: readonly AiMessage[],
      options?: AiChatOptions<T>,
    ) {
      return provider.chat<T>(messages, { ...options, model: options?.model ?? model });
    },
    structured<S extends z.ZodType>(
      messages: readonly AiMessage[],
      schema: S,
      options: AiStructuredOptions,
    ) {
      return provider.structured(messages, schema, { ...options, model: options.model ?? model });
    },
  };
}

type SettingsRow = {
  providerEnabled: boolean;
  model: string | null;
  quotaDailyRequests: number | null;
  quotaDailyTokens: number | null;
  quotaMonthlyRequests: number | null;
  quotaMonthlyTokens: number | null;
  ratePerMinute: number | null;
  budgetMonthlyMicros: bigint | null;
};

/** Row → overrides (BIGINT micros are ≤ 2^53 − 1 by CHECK). */
export function overridesOf(row: SettingsRow | null): AiRuntimeOverrides {
  if (!row) return NO_AI_OVERRIDES;
  return {
    providerEnabled: row.providerEnabled,
    model: row.model,
    dailyRequests: row.quotaDailyRequests,
    dailyTokens: row.quotaDailyTokens,
    monthlyRequests: row.quotaMonthlyRequests,
    monthlyTokens: row.quotaMonthlyTokens,
    ratePerMinute: row.ratePerMinute,
    budgetMonthlyMicros: row.budgetMonthlyMicros === null ? null : Number(row.budgetMonthlyMicros),
  };
}

/**
 * Reads the overrides from PostgreSQL on every call — one primary-key read, so a change reaches
 * every API and worker process on its next AI call with no cache to invalidate (ADR-0096).
 */
@Injectable()
export class AiRuntimeSettingsService implements AiRuntimeSource {
  constructor(private readonly prisma: PrismaService) {}

  async read(): Promise<AiRuntimeOverrides> {
    return overridesOf(await this.prisma.aiRuntimeSettings.findUnique({ where: { id: 1 } }));
  }
}
