import { SYSTEM_MODULE_KEYS } from '@habit/shared-types';
import { z } from 'zod';

/**
 * Admin system settings (backlog P10-12 part 1, ADR-0091): module switches and maintenance mode
 * under `/api/v1/admin/system`. Not in the OpenAPI document (ADR-0005).
 */

/** `:key` — a registry key; anything else is refused (400) before the route runs. */
export const adminSystemModuleParamSchema = z.enum(SYSTEM_MODULE_KEYS as [string, ...string[]]);

export const adminSystemModuleBodySchema = z.strictObject({ enabled: z.boolean() });
export type AdminSystemModuleInput = z.output<typeof adminSystemModuleBodySchema>;

/** A notice line: trimmed plain text, no control characters, 1–500 characters; empty → none. */
const noticeSchema = z
  .string()
  .trim()
  .max(500)
  // eslint-disable-next-line no-control-regex -- refuses control characters in a notice
  .regex(/^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/, 'no control characters')
  .transform((v) => (v === '' ? null : v))
  .nullable();

export const adminMaintenanceBodySchema = z.strictObject({
  enabled: z.boolean(),
  message: z.strictObject({ en: noticeSchema.optional(), fa: noticeSchema.optional() }).optional(),
  retryAfterSeconds: z.number().int().min(60).max(86_400).nullable().optional(),
});
export type AdminMaintenanceInput = z.output<typeof adminMaintenanceBodySchema>;

export interface AdminSystemModuleResponse {
  key: string;
  /** Core modules cannot be switched off (always `enabled`). */
  core: boolean;
  enabled: boolean;
  defaultEnabled: boolean;
  /** Last change of a stored switch, or `null` when the module is at its default. */
  updatedAt: string | null;
}

export interface AdminSystemModulesResponse {
  items: AdminSystemModuleResponse[];
}

export interface AdminMaintenanceResponse {
  enabled: boolean;
  message: { en: string | null; fa: string | null };
  retryAfterSeconds: number | null;
  startedAt: string | null;
  updatedAt: string;
}
