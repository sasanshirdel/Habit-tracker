import { z } from 'zod';
import {
  SECURITY_EVENT_TYPES,
  type SecurityEventType,
  type SecurityFlag,
} from './admin-security.policy.js';

/**
 * Request and response shapes of the admin security view under `/api/v1/admin/security`
 * (backlog P10-13 part 1, ADR-0099). Not in the OpenAPI document (ADR-0005).
 */

/** The event list's time windows (hours): 1 h, 24 h, 7 d, 30 d, 90 d (the signal retention). */
export const SECURITY_EVENT_WINDOWS_HOURS = [1, 24, 168, 720, 2160] as const;
export type SecurityEventWindowHours = (typeof SECURITY_EVENT_WINDOWS_HOURS)[number];

export const adminSecurityEventsQuerySchema = z.strictObject({
  type: z.enum(SECURITY_EVENT_TYPES).optional(),
  source: z.enum(['admin', 'customer']).optional(),
  hours: z
    .enum(SECURITY_EVENT_WINDOWS_HOURS.map(String) as [string, ...string[]])
    .default('24')
    .transform((v) => Number(v) as SecurityEventWindowHours),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AdminSecurityEventsQuery = z.output<typeof adminSecurityEventsQuerySchema>;

/** One event of the list: an admin audit record or an aggregated customer signal row. */
export type AdminSecurityEventItem =
  | {
      source: 'admin';
      id: string;
      type: SecurityEventType;
      occurredAt: string;
      count: 1;
      ipPrefix: string | null;
      /** The audit record this event is (same id), and its chain position. */
      auditEventId: string;
      auditSeq: string;
      actorAdminId: string | null;
      targetAdminId: string | null;
      reason: string | null;
      purpose: string | null;
    }
  | {
      source: 'customer';
      id: string;
      type: SecurityEventType;
      /** The last signal of the row; `firstSeenAt` its first. */
      occurredAt: string;
      firstSeenAt: string;
      count: number;
      ipPrefix: string | null;
      /** Identifier-like detail, e.g. the exceeded rate-limit policy. */
      detail: string | null;
    };

export interface AdminSecurityEventsResponse {
  hours: number;
  retentionDays: number;
  items: AdminSecurityEventItem[];
}

export interface AdminSecurityOverviewResponse {
  generatedAt: string;
  retentionDays: number;
  /** Counts per type: last 15 minutes (flag window), 24 hours and 7 days. */
  counts: {
    last15m: Record<SecurityEventType, number>;
    last24h: Record<SecurityEventType, number>;
    last7d: Record<SecurityEventType, number>;
  };
  flags: SecurityFlag[];
  /** Customer signals are written up to this late (per-process aggregation). */
  signalDelaySeconds: number;
}

export interface AdminAuditChainResponse {
  verifiedAt: string;
  /** Whether every hash link from the first chained record verifies. */
  intact: boolean;
  /** `seq` of the first record whose link does not verify, or null. */
  firstBrokenSeq: string | null;
  /** Records in the log, and the head (latest) record's `seq` and hash (to anchor elsewhere). */
  records: number;
  headSeq: string | null;
  headHash: string | null;
}
