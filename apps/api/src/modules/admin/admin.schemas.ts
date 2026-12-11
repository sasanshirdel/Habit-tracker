import { z } from 'zod';
import { newPasswordSchema, signInCredentialsSchema } from '@habit/shared-validation';

/**
 * Admin API schemas (backlog P10-01, ADR-0083). Admin routes are never in the public OpenAPI
 * document (ADR-0005, SECURITY.md §8), so these are plain zod schemas, not OpenAPI components.
 */

/** `POST /admin/auth/login`: same field rules as customer sign-in (NFKC, trimmed address). */
export const adminLoginBodySchema = z.strictObject({
  email: signInCredentialsSchema.shape.email,
  password: signInCredentialsSchema.shape.password,
});
export type AdminLoginInput = z.output<typeof adminLoginBodySchema>;

export interface AdminLoginResponse {
  /** Always `true`: a new session must still complete MFA (`/admin/mfa`, P10-03). */
  readonly mfaRequired: boolean;
  /** Hard end of the new session (ISO 8601, UTC). */
  readonly expiresAt: string;
  /** Admin CSRF token of the new session, for `X-CSRF-Token` on unsafe admin requests. */
  readonly csrfToken: string;
}

export interface AdminSessionResponse {
  /** `null` until the session completed MFA. */
  readonly admin: { readonly id: string; readonly email: string; readonly role: string } | null;
  /** The role's permissions (P10-04; empty until MFA) — UX only, the server decides. */
  readonly permissions: readonly string[];
  /** Until when sensitive actions need no new step-up (P10-04); `null` before MFA. */
  readonly stepUpExpiresAt: string | null;
  readonly mfaVerified: boolean;
  readonly expiresAt: string;
  readonly idleExpiresAt: string;
  readonly csrfToken: string;
}

/** `POST /admin/mfa/totp/enrolment/confirm` (P10-03, ADR-0084). */
export const adminTotpConfirmBodySchema = z.strictObject({
  code: z.string().min(1).max(16),
});
export type AdminTotpConfirmInput = z.output<typeof adminTotpConfirmBodySchema>;

/** `POST /admin/mfa/verify` (P10-03, ADR-0084): a TOTP code or a recovery code. */
export const adminMfaVerifyBodySchema = z.strictObject({
  method: z.enum(['totp', 'recovery_code']),
  code: z.string().min(1).max(64),
});
export type AdminMfaVerifyInput = z.output<typeof adminMfaVerifyBodySchema>;

export interface AdminMfaStatusResponse {
  readonly totp: { readonly enrolled: boolean; readonly pending: boolean };
  readonly recoveryCodesRemaining: number;
  readonly enrolmentRequired: boolean;
}

export interface AdminTotpEnrolmentResponse {
  /** Base32 secret (shown once, for manual entry). */
  readonly secret: string;
  /** `otpauth://totp/…` provisioning URI (for a QR code). */
  readonly otpauthUri: string;
}

/** A session that just completed MFA: new cookie, new CSRF token. */
export interface AdminMfaCompletedResponse {
  readonly mfaVerified: true;
  readonly expiresAt: string;
  readonly csrfToken: string;
  /** Recovery codes, only when this step issued them (shown once). */
  readonly recoveryCodes?: readonly string[];
}

export interface AdminRecoveryCodesResponse {
  readonly recoveryCodes: readonly string[];
}

/** `POST /admin/enrolment/start` (P10-02, ADR-0085): the token and the password the admin chose. */
export const adminEnrolmentStartBodySchema = z.strictObject({
  token: z.string().min(1).max(128),
  password: newPasswordSchema,
});
export type AdminEnrolmentStartInput = z.output<typeof adminEnrolmentStartBodySchema>;

/** `POST /admin/enrolment/complete` (P10-02, ADR-0085): the token and a TOTP code. */
export const adminEnrolmentCompleteBodySchema = z.strictObject({
  token: z.string().min(1).max(128),
  code: z.string().min(1).max(16),
});
export type AdminEnrolmentCompleteInput = z.output<typeof adminEnrolmentCompleteBodySchema>;

export interface AdminEnrolmentStartResponse extends AdminTotpEnrolmentResponse {
  /** When the enrolment token expires (ISO 8601, UTC): finish before then. */
  readonly expiresAt: string;
}

export interface AdminEnrolmentCompleteResponse {
  /** Always `active`: the identity may now sign in (password + TOTP). */
  readonly status: 'active';
  /** Recovery codes (shown once). */
  readonly recoveryCodes: readonly string[];
}

// --- RBAC, step-up and admin management (P10-04, ADR-0086) ------------------------------------

const adminRoleSchema = z.enum([
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
]);

/** `POST /admin/auth/step-up`: a fresh TOTP code. */
export const adminStepUpBodySchema = z.strictObject({
  code: z.string().min(1).max(16),
});
export type AdminStepUpInput = z.output<typeof adminStepUpBodySchema>;

export interface AdminStepUpResponse {
  /** Until when sensitive actions need no new step-up (ISO 8601, UTC). */
  readonly stepUpExpiresAt: string;
  readonly expiresAt: string;
  /** The session token rotated: the new admin CSRF token. */
  readonly csrfToken: string;
}

/** `:id` of an admin identity. */
export const adminIdParamSchema = z.uuid();

/** `POST /admin/admins/invitations`. */
export const adminInviteBodySchema = z.strictObject({
  email: signInCredentialsSchema.shape.email,
  role: adminRoleSchema,
});
export type AdminInviteInput = z.output<typeof adminInviteBodySchema>;

/** `PUT /admin/admins/:id/role`. */
export const adminRoleChangeBodySchema = z.strictObject({ role: adminRoleSchema });
export type AdminRoleChangeInput = z.output<typeof adminRoleChangeBodySchema>;

export interface AdminSummaryResponse {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  readonly status: string;
  readonly mfaEnrolled: boolean;
  readonly createdAt: string;
}

export interface AdminListResponse {
  readonly items: readonly AdminSummaryResponse[];
}

export interface AdminInvitationResponse {
  readonly admin: AdminSummaryResponse;
  /** Single-use enrolment token (shown once): the invitee uses it at `/admin/enrolment`. */
  readonly enrolmentToken: string;
  readonly expiresAt: string;
}

export interface AdminInvitationReissueResponse {
  readonly enrolmentToken: string;
  readonly expiresAt: string;
}

/**
 * `GET /admin/audit-events` (P10-05, ADR-0087): newest first, cursor pagination, filters by
 * actor admin, action, outcome, target (type + id) and occurrence range `[from, to)`.
 */
export const adminAuditListQuerySchema = z
  .strictObject({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(200).optional(),
    actorAdminId: z.uuid().optional(),
    action: z
      .string()
      .max(100)
      .regex(/^admin(\.[a-z][a-z0-9_]*){1,4}$/)
      .optional(),
    outcome: z.enum(['success', 'refused']).optional(),
    targetType: z
      .string()
      .regex(/^[a-z][a-z_]{0,39}$/)
      .optional(),
    targetId: z.string().min(1).max(100).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((q) => q.targetId === undefined || q.targetType !== undefined, {
    message: 'targetId needs targetType.',
    path: ['targetId'],
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to), {
    message: 'from must be before to.',
    path: ['from'],
  });
export type AdminAuditListQuery = z.output<typeof adminAuditListQuerySchema>;

export interface AdminAuditEventResponse {
  readonly id: string;
  readonly occurredAt: string;
  readonly action: string;
  readonly outcome: string;
  readonly actor: {
    readonly type: string;
    readonly adminId: string | null;
    readonly label: string | null;
    readonly sessionId: string | null;
  };
  readonly target: { readonly type: string; readonly id: string } | null;
  readonly request: {
    readonly id: string | null;
    readonly ipPrefix: string | null;
    readonly userAgent: string | null;
    readonly host: string | null;
  };
  readonly details: Record<string, unknown>;
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  /** Whether the record is part of the hash chain (records before P10-05 are not). */
  readonly chained: boolean;
}

export interface AdminAuditListResponse {
  readonly data: readonly AdminAuditEventResponse[];
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}
