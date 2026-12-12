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

// --- Passkeys / WebAuthn (P10-03, ADR-0088) ------------------------------------------------------

/** base64url (no padding), bounded. */
const b64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

const transportSchema = z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

/**
 * The browser's `PublicKeyCredential.toJSON()` of `navigator.credentials.create()` (WebAuthn L3).
 * Shape and sizes only — the WebAuthn library verifies the content. Unknown keys are dropped.
 */
export const adminPasskeyRegistrationResponseSchema = z.object({
  id: b64url(1400),
  rawId: b64url(1400),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: b64url(4096),
    attestationObject: b64url(16384),
    transports: z.array(transportSchema).max(8).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: b64url(4096).optional(),
    authenticatorData: b64url(8192).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});

/** The browser's `PublicKeyCredential.toJSON()` of `navigator.credentials.get()`. */
export const adminPasskeyAuthenticationResponseSchema = z.object({
  id: b64url(1400),
  rawId: b64url(1400),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: b64url(4096),
    authenticatorData: b64url(8192),
    signature: b64url(1024),
    userHandle: b64url(128).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});
export type AdminPasskeyAuthenticationResponse = z.output<
  typeof adminPasskeyAuthenticationResponseSchema
>;
export type AdminPasskeyRegistrationResponse = z.output<
  typeof adminPasskeyRegistrationResponseSchema
>;

/** `POST /admin/mfa/passkeys/registration/verify`: the new credential and the admin's label. */
export const adminPasskeyRegistrationBodySchema = z.strictObject({
  response: adminPasskeyRegistrationResponseSchema,
  name: z.string().trim().min(1).max(64).optional(),
});
export type AdminPasskeyRegistrationInput = z.output<typeof adminPasskeyRegistrationBodySchema>;

/** `POST /admin/mfa/passkeys/authentication/options`: for sign-in MFA or for a step-up. */
export const adminPasskeyAuthenticationOptionsBodySchema = z.strictObject({
  purpose: z.enum(['sign_in', 'step_up']),
});
export type AdminPasskeyAuthenticationOptionsInput = z.output<
  typeof adminPasskeyAuthenticationOptionsBodySchema
>;

/** A registered passkey as the admin sees it (no key material). */
export interface AdminPasskeyView {
  readonly id: string;
  readonly name: string;
  readonly transports: readonly string[];
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface AdminPasskeyListResponse {
  readonly passkeys: readonly AdminPasskeyView[];
}

/**
 * `POST /admin/mfa/passkeys/registration/verify`: the new passkey; when it was the identity's
 * first factor (password-only session), MFA is complete too — new cookie, CSRF token and the
 * recovery codes (shown once).
 */
export interface AdminPasskeyRegisteredResponse {
  readonly passkey: AdminPasskeyView;
  readonly mfaVerified?: true;
  readonly expiresAt?: string;
  readonly csrfToken?: string;
  readonly recoveryCodes?: readonly string[];
}

/**
 * `POST /admin/mfa/verify` (P10-03, ADR-0084, ADR-0088): a TOTP code, a recovery code, or a
 * passkey assertion (after `POST /admin/mfa/passkeys/authentication/options`).
 */
export const adminMfaVerifyBodySchema = z.union([
  z.strictObject({
    method: z.enum(['totp', 'recovery_code']),
    code: z.string().min(1).max(64),
  }),
  z.strictObject({
    method: z.literal('passkey'),
    response: adminPasskeyAuthenticationResponseSchema,
  }),
]);
export type AdminMfaVerifyInput = z.output<typeof adminMfaVerifyBodySchema>;

export interface AdminMfaStatusResponse {
  readonly totp: { readonly enrolled: boolean; readonly pending: boolean };
  /** Registered passkeys (P10-03, ADR-0088) and whether passkeys are configured on the server. */
  readonly passkeys: { readonly count: number; readonly available: boolean };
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

/** `POST /admin/auth/step-up`: a fresh TOTP code, or a passkey assertion (ADR-0088). */
export const adminStepUpBodySchema = z.union([
  z.strictObject({
    code: z.string().min(1).max(16),
  }),
  z.strictObject({
    method: z.literal('passkey'),
    response: adminPasskeyAuthenticationResponseSchema,
  }),
]);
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

/** A UTC calendar day `YYYY-MM-DD` that exists. */
const utcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((day) => {
    const date = new Date(`${day}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
  }, 'Not a calendar day.');

const DAY_MS = 86_400_000;

/**
 * `GET /admin/dashboard/period` (P10-06): inclusive UTC days, both or neither; `from ≤ to`, at
 * most 366 days, and `to` not after today (UTC) — there is nothing to count in the future.
 */
export const adminDashboardPeriodQuerySchema = z
  .strictObject({ from: utcDay.optional(), to: utcDay.optional() })
  .refine((q) => (q.from === undefined) === (q.to === undefined), {
    message: 'Give both from and to, or neither.',
    path: ['from'],
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from must not be after to.',
    path: ['from'],
  })
  .refine((q) => !q.from || !q.to || (Date.parse(q.to) - Date.parse(q.from)) / DAY_MS + 1 <= 366, {
    message: 'At most 366 days.',
    path: ['to'],
  })
  .refine((q) => !q.to || q.to <= new Date().toISOString().slice(0, 10), {
    message: 'to must not be after today (UTC).',
    path: ['to'],
  });
export type AdminDashboardPeriodQuery = z.output<typeof adminDashboardPeriodQuerySchema>;
