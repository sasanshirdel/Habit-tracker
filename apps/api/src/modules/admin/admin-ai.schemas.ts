import { PROMPT_KEY_MAX, PROMPT_KEY_PATTERN } from '@habit/ai';
import { z } from 'zod';
import { adminReasonSchema } from './admin-billing.schemas.js';

/**
 * AI management console (backlog P10-09 part 1, ADR-0096) under `/api/v1/admin/ai`. Not in the
 * OpenAPI document (ADR-0005).
 *
 * **No conversation content ever reaches the admin**: the usage views are aggregates of the
 * metadata-only ledger `ai_usage_events` (counts, tokens, cost, error codes); no route reads
 * `ai_conversations`, `ai_messages`, `ai_plan_drafts` or `ai_tool_actions`. API keys are never
 * returned — only whether one is configured.
 */

/** Same syntax as `AI_MODEL` (ADR-0061). */
const MODEL = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);

const nullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable();

/**
 * `PUT /admin/ai/config` — the **whole** set of runtime overrides (`null` = use the environment
 * value). Ranges equal those of the `AI_*` environment variables (ADR-0062) and the table CHECKs.
 */
export const adminAiConfigBodySchema = z.strictObject({
  providerEnabled: z.boolean(),
  model: MODEL.nullable(),
  limits: z.strictObject({
    dailyRequests: nullableInt(0, 100_000),
    dailyTokens: nullableInt(0, 100_000_000),
    monthlyRequests: nullableInt(0, 1_000_000),
    monthlyTokens: nullableInt(0, 1_000_000_000),
  }),
  ratePerMinute: nullableInt(1, 10_000),
  budgetMonthlyMicros: nullableInt(0, Number.MAX_SAFE_INTEGER),
  reason: adminReasonSchema,
  requestKey: z.uuid(),
});
export type AdminAiConfigInput = z.output<typeof adminAiConfigBodySchema>;

/** Usage window: the last `days` whole UTC days, today included. */
export const ADMIN_AI_USAGE_DAYS = [1, 7, 30, 90] as const;

export const adminAiUsageQuerySchema = z.strictObject({
  days: z.coerce
    .number()
    .int()
    .refine((d) => (ADMIN_AI_USAGE_DAYS as readonly number[]).includes(d), {
      message: 'days must be 1, 7, 30 or 90',
    })
    .default(30),
});
export type AdminAiUsageQuery = z.output<typeof adminAiUsageQuerySchema>;

export const adminAiPromptKeyParamSchema = z.string().max(PROMPT_KEY_MAX).regex(PROMPT_KEY_PATTERN);

/** `POST /admin/ai/prompts/:key/activate` — make an existing version the active one (rollback). */
export const adminAiPromptActivateBodySchema = z.strictObject({
  version: z.number().int().min(1).max(1_000_000),
  reason: adminReasonSchema,
  requestKey: z.uuid(),
});
export type AdminAiPromptActivateInput = z.output<typeof adminAiPromptActivateBodySchema>;

/** One setting: what is enforced, the environment value and the admin override (`null` = none). */
export interface AdminAiSettingValue<T> {
  effective: T;
  environment: T;
  override: T | null;
}

export interface AdminAiPlanQuotaView {
  planKey: string;
  version: number;
  /** `null` = the plan sets no monthly limit, so the global monthly limit applies. */
  monthlyRequests: number | null;
  monthlyTokens: number | null;
}

/** `GET /admin/ai/config` (`ai.read`). Never a key, a key fragment or a provider URL. */
export interface AdminAiConfigView {
  provider: {
    /** The provider the environment configures (`AI_PROVIDER`): `none`, `fake`, … */
    id: string;
    /** The environment configures a working provider (not `none`). */
    configured: boolean;
    /** Whether an API key is set in the environment / secret store — yes / no only. */
    apiKeyConfigured: boolean;
    /** Admin switch (`true` unless an admin switched the provider off). */
    adminEnabled: boolean;
    /** AI calls can run now: configured and not switched off. */
    enabled: boolean;
  };
  model: {
    effective: string | null;
    environment: string | null;
    override: string | null;
    /** The server-configured models an admin may select (`AI_MODEL` + `AI_MODEL_OPTIONS`). */
    options: string[];
  };
  limits: {
    dailyRequests: AdminAiSettingValue<number>;
    dailyTokens: AdminAiSettingValue<number>;
    monthlyRequests: AdminAiSettingValue<number>;
    monthlyTokens: AdminAiSettingValue<number>;
  };
  ratePerMinute: AdminAiSettingValue<number>;
  /** `null` effective / environment = no cap; `0` = every call refused. Micro-units of `currency`. */
  budgetMonthlyMicros: AdminAiSettingValue<number | null>;
  currency: string;
  /** Monthly limits of each published plan version (ADR-0075); they win over the global monthly limit. */
  planQuotas: AdminAiPlanQuotaView[];
  /** The AI coach module switch (ADR-0091) — the kill switch, changed on the System page. */
  killSwitch: { module: 'ai_coach'; enabled: boolean };
  updatedAt: string | null;
}

export interface AdminAiConfigResponse {
  changed: boolean;
  config: AdminAiConfigView;
}

export interface AdminAiCost {
  currency: string;
  micros: number;
}

export interface AdminAiCounts {
  requests: number;
  succeeded: number;
  failed: number;
  /** Refused by the quota, rate limit or budget (`blocked_*`). */
  blocked: number;
  /** Failed with `AI_CONTENT_BLOCKED` (the provider's content policy refused). */
  contentRefused: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: AdminAiCost[];
}

/** `GET /admin/ai/usage?days` (`ai.read`): aggregates only — no user id, no content. */
export interface AdminAiUsageView {
  days: number;
  /** Inclusive UTC days. */
  from: string;
  to: string;
  totals: AdminAiCounts & {
    /** Distinct users with at least one ledger row in the window. */
    users: number;
    byStatus: Record<string, number>;
  };
  daily: (AdminAiCounts & { day: string })[];
  models: (AdminAiCounts & { provider: string; model: string | null })[];
  features: (AdminAiCounts & { feature: string })[];
  errors: { code: string; count: number }[];
}

/** `GET /admin/ai/users/:userId/usage?days` — one account's counts, by id only (audited). */
export interface AdminAiUserUsageView {
  userId: string;
  days: number;
  from: string;
  to: string;
  totals: AdminAiCounts;
  daily: (AdminAiCounts & { day: string })[];
}

export interface AdminAiPromptVersionView {
  version: number;
  active: boolean;
  outputSchema: string | null;
  modelHint: string | null;
  /** Length of the template in characters (the template text itself is not returned). */
  templateLength: number;
  createdAt: string;
}

/** `GET /admin/ai/prompts` (`ai.read`): every prompt key with its versions (system data). */
export interface AdminAiPromptView {
  key: string;
  activeVersion: number | null;
  versions: AdminAiPromptVersionView[];
}

export interface AdminAiPromptActivateResponse {
  changed: boolean;
  prompt: AdminAiPromptView;
}
