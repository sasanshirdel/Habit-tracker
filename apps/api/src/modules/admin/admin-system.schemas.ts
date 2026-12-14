import { SYSTEM_MODULE_KEYS } from '@habit/shared-types';
import { z } from 'zod';
import { QUEUE_NAMES } from '../../queue/index.js';
import {
  SYSTEM_ERROR_WINDOWS_HOURS,
  type SystemErrorGroup,
  type SystemErrorRecent,
  type SystemErrorWindowHours,
} from '../system/index.js';
import { JOB_ID_PATTERN } from './admin-jobs.policy.js';

/**
 * Admin system management under `/api/v1/admin/system` (backlog P10-12): module switches and
 * maintenance mode (part 1, ADR-0091), background jobs and server errors (part 2, ADR-0093). Not
 * in the OpenAPI document (ADR-0005).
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

// --- Background jobs and server errors (P10-12 part 2, ADR-0093) ---------------------------------

/** `:queue` — a queue the API knows; anything else → 400. */
export const adminQueueParamSchema = z.enum(QUEUE_NAMES as unknown as [string, ...string[]]);

/** `:jobId` — a BullMQ job id (numeric, deterministic or scheduler ids). */
export const adminJobIdParamSchema = z.string().regex(JOB_ID_PATTERN);

export const adminFailedJobsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type AdminFailedJobsQuery = z.output<typeof adminFailedJobsQuerySchema>;

export const adminSystemErrorsQuerySchema = z.strictObject({
  hours: z
    .enum(SYSTEM_ERROR_WINDOWS_HOURS.map(String) as [string, ...string[]])
    .default('24')
    .transform((v) => Number(v) as SystemErrorWindowHours),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AdminSystemErrorsQuery = z.output<typeof adminSystemErrorsQuerySchema>;

export interface AdminQueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
}

export interface AdminQueueResponse {
  name: string;
  paused: boolean;
  counts: AdminQueueCounts;
}

export interface AdminQueuesResponse {
  items: AdminQueueResponse[];
  /** Failed jobs are kept this many days, completed ones this many hours (queue defaults). */
  retention: { failedDays: number; completedHours: number };
}

export interface AdminFailedJobResponse {
  id: string;
  name: string | null;
  attemptsMade: number;
  maxAttempts: number;
  createdAt: string | null;
  processedAt: string | null;
  failedAt: string | null;
  /** First line of the failure reason with personal data and secrets replaced. */
  reason: string | null;
  /** Top-level payload key names only — never values. */
  payloadKeys: string[];
}

export interface AdminFailedJobsResponse {
  queue: string;
  items: AdminFailedJobResponse[];
}

export interface AdminJobRetryResponse {
  queue: string;
  id: string;
  /** `false` when the job was no longer failed (already retried, running or done) — idempotent. */
  retried: boolean;
  state: string;
}

export interface AdminSystemErrorsResponse {
  hours: number;
  retentionDays: number;
  total: number;
  groups: SystemErrorGroup[];
  recent: SystemErrorRecent[];
}
