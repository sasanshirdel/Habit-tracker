/**
 * Response shapes of the admin API the console reads (mirrors `apps/api/src/modules/admin/
 * admin.schemas.ts`; admin routes are not in the OpenAPI document, ADR-0005).
 */
export interface AdminSession {
  readonly admin: { readonly id: string; readonly email: string; readonly role: string } | null;
  readonly permissions: readonly string[];
  readonly stepUpExpiresAt: string | null;
  readonly mfaVerified: boolean;
  readonly expiresAt: string;
  readonly idleExpiresAt: string;
  readonly csrfToken: string;
}

export interface LoginResponse {
  readonly mfaRequired: boolean;
  readonly expiresAt: string;
  readonly csrfToken: string;
}

export interface MfaStatus {
  readonly totp: { readonly enrolled: boolean; readonly pending: boolean };
  readonly passkeys: { readonly count: number; readonly available: boolean };
  readonly recoveryCodesRemaining: number;
  readonly enrolmentRequired: boolean;
}

export interface MfaCompleted {
  readonly mfaVerified: true;
  readonly expiresAt: string;
  readonly csrfToken: string;
  readonly recoveryCodes?: readonly string[];
}

export interface StepUpResponse {
  readonly stepUpExpiresAt: string;
  readonly expiresAt: string;
  readonly csrfToken: string;
}

export interface PasskeyView {
  readonly id: string;
  readonly name: string;
  readonly transports: readonly string[];
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface PasskeyRegistered {
  readonly passkey: PasskeyView;
  readonly mfaVerified?: true;
  readonly csrfToken?: string;
  readonly recoveryCodes?: readonly string[];
}

export interface EnrolmentStart {
  readonly secret: string;
  readonly otpauthUri: string;
  readonly expiresAt: string;
}

export interface EnrolmentComplete {
  readonly status: 'active';
  readonly recoveryCodes: readonly string[];
}

export const ADMIN_ROLES = [
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_STATUSES = ['pending', 'active', 'disabled'] as const;

export interface AdminSummary {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  readonly status: string;
  readonly mfaEnrolled: boolean;
  readonly createdAt: string;
}

export interface Invitation {
  readonly admin?: AdminSummary;
  readonly enrolmentToken: string;
  readonly expiresAt: string;
}

export interface AuditEvent {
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
  readonly chained: boolean;
}

export interface AuditPage {
  readonly data: readonly AuditEvent[];
  readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean };
}
