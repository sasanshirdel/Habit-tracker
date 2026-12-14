import { z } from 'zod';
import { adminReasonSchema } from './admin-billing.schemas.js';

/**
 * Admin user management (backlog P10-07 part 1, ADR-0094) under `/api/v1/admin/users`. Not in the
 * OpenAPI document (ADR-0005). The views carry **account metadata only** — never habit, check-in,
 * goal, task, journal, mood, focus, capture, review or AI content, never a password hash, token or
 * session token. The e-mail address is masked unless the admin holds `users.email.read`.
 */

/** Account states an admin sees (a soft-deleted account is treated as not existing, ADR-0025). */
export const ADMIN_USER_STATUSES = ['active', 'suspended'] as const;
export type AdminUserStatus = (typeof ADMIN_USER_STATUSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The directory query: `q` is an **exact** account id or an **exact** e-mail address
 * (case-insensitive, as stored) — no prefix, substring or fuzzy search (decision #84 (1)); without
 * `q`, the newest accounts page by page, optionally only one `status`.
 */
export const adminUserListQuerySchema = z
  .strictObject({
    q: z.string().trim().min(3).max(254).optional(),
    status: z.enum(ADMIN_USER_STATUSES).optional(),
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine((query) => query.q === undefined || UUID.test(query.q) || query.q.includes('@'), {
    message: 'q must be an account id or an e-mail address',
    path: ['q'],
  });
export type AdminUserListQuery = z.output<typeof adminUserListQuerySchema>;

/** Body of every write: why (audited) and a client key per attempt (audited as `attemptId`). */
export const adminUserActionBodySchema = z.strictObject({
  reason: adminReasonSchema,
  requestKey: z.uuid(),
});
export type AdminUserActionInput = z.output<typeof adminUserActionBodySchema>;

export interface AdminUserPlanView {
  /** Plan key of the subscription in force (live, or canceled until its end). */
  key: string;
  status: string;
}

/** One account in the directory. */
export interface AdminUserSummaryView {
  id: string;
  /** Masked (`s***@e***.com`) unless the admin holds `users.email.read`. */
  email: string;
  emailMasked: boolean;
  emailVerified: boolean;
  status: AdminUserStatus;
  createdAt: string;
  /** Registration / preference language, or null when no preference row exists. */
  locale: string | null;
  /** The subscription in force, or null (the free default). */
  plan: AdminUserPlanView | null;
  /** UTC calendar day of the latest session use still on record (ended sessions are purged). */
  lastActiveOn: string | null;
}

/** One account's detail (adds what the actions need). */
export interface AdminUserDetailView extends AdminUserSummaryView {
  suspendedAt: string | null;
  /** Open sessions now (not revoked, not expired, not idle). */
  activeSessions: number;
}

export interface AdminUserListResponse {
  items: AdminUserSummaryView[];
  nextCursor: string | null;
}

/** Answer of a write: whether anything changed (a repeat changes nothing) and the account now. */
export interface AdminUserActionResponse {
  changed: boolean;
  user: AdminUserDetailView;
}
