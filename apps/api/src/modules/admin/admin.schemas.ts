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
