import { codeForStatus, isApiErrorCode, type ApiErrorCode } from '@habit/shared-types';

/** Failures before the API answered: no response, too slow, or not the API's JSON. */
export type ClientErrorCode = 'NETWORK_ERROR' | 'TIMEOUT' | 'INVALID_RESPONSE';
export type ErrorCode = ApiErrorCode | ClientErrorCode;

/** Every failed admin API call rejects with this. Show the localized text for `code`. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    /** The envelope's `details` object when it had one (e.g. `{ reason }` of a refusal). */
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/** `details.reason` of an API error when it is a string (e.g. `ADMIN_REFUND_REFUSED`). */
export function detailsReasonOf(error: unknown): string | undefined {
  const reason = isApiError(error) ? error.details?.reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

/** The code of a non-2xx response: the envelope's when valid, else derived from the status. */
export function codeFromResponse(status: number, envelopeCode: unknown): ApiErrorCode {
  return isApiErrorCode(envelopeCode) ? envelopeCode : codeForStatus(status);
}

/**
 * Error codes the console has its own message for (`errors.<CODE>` in the catalogues); every
 * other code shows `errors.generic`. The i18n test keeps this list and the catalogues in step.
 */
export const LOCALIZED_ERROR_CODES = [
  'NETWORK_ERROR',
  'TIMEOUT',
  'INVALID_RESPONSE',
  'INVALID_CREDENTIALS',
  'UNAUTHENTICATED',
  'CSRF_FAILED',
  'RATE_LIMITED',
  'FORBIDDEN',
  'NOT_FOUND',
  'INVALID_CURSOR',
  'VALIDATION_FAILED',
  'CONFLICT',
  'SERVICE_UNAVAILABLE',
  'ADMIN_MFA_REQUIRED',
  'ADMIN_MFA_INVALID_CODE',
  'ADMIN_MFA_ALREADY_ENROLLED',
  'ADMIN_MFA_LAST_FACTOR',
  'ADMIN_MFA_ENROLMENT_REQUIRED',
  'ADMIN_ENROLMENT_INVALID_TOKEN',
  'ADMIN_PERMISSION_DENIED',
  'ADMIN_STEP_UP_REQUIRED',
  'ADMIN_ROLE_ESCALATION',
  'ADMIN_LAST_OWNER',
  'ADMIN_EMAIL_IN_USE',
  'ADMIN_STATE_CONFLICT',
  'ADMIN_PASSKEY_NOT_ENROLLED',
  'ADMIN_PASSKEY_REGISTRATION_FAILED',
  'ADMIN_PASSKEY_REQUIRED',
  'SYSTEM_MODULE_LOCKED',
  'ADMIN_PLAN_CHANGE_REFUSED',
  'PLAN_NOT_GRANTABLE',
  'ADMIN_PLAN_EDIT_REFUSED',
  'ADMIN_COUPON_REFUSED',
  'ADMIN_REFUND_REFUSED',
  'PASSKEY_CANCELLED',
  'PASSKEY_UNSUPPORTED',
] as const;
export type LocalizedErrorCode = (typeof LOCALIZED_ERROR_CODES)[number];

/** The message key for an error: its own when localized, else the generic one. */
export function errorMessageKey(error: unknown): `errors.${LocalizedErrorCode | 'generic'}` {
  const code = isApiError(error)
    ? error.code
    : error instanceof Error &&
        (error.name === 'PasskeyCancelled' || error.name === 'NotAllowedError')
      ? 'PASSKEY_CANCELLED'
      : error instanceof Error && error.name === 'PasskeyUnsupported'
        ? 'PASSKEY_UNSUPPORTED'
        : undefined;
  return code && (LOCALIZED_ERROR_CODES as readonly string[]).includes(code)
    ? `errors.${code as LocalizedErrorCode}`
    : 'errors.generic';
}
