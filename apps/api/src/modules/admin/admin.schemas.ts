import { z } from 'zod';
import { signInCredentialsSchema } from '@habit/shared-validation';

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
  /** Always `true` until P10-03: the session must still complete MFA. */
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
