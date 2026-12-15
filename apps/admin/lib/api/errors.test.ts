import { describe, expect, it } from 'vitest';
import { ApiError, codeFromResponse, detailsReasonOf, errorMessageKey } from './errors';

describe('error messages', () => {
  it('maps localized codes to their own key and everything else to generic', () => {
    expect(errorMessageKey(new ApiError('ADMIN_STEP_UP_REQUIRED', 'x', 403))).toBe(
      'errors.ADMIN_STEP_UP_REQUIRED',
    );
    expect(errorMessageKey(new ApiError('HABIT_ARCHIVED', 'x', 409))).toBe('errors.generic');
    expect(errorMessageKey(new Error('boom'))).toBe('errors.generic');
    expect(errorMessageKey(null)).toBe('errors.generic');
  });

  it('maps a cancelled or unsupported passkey ceremony', () => {
    const cancelled = new Error('x');
    cancelled.name = 'PasskeyCancelled';
    const unsupported = new Error('x');
    unsupported.name = 'PasskeyUnsupported';
    expect(errorMessageKey(cancelled)).toBe('errors.PASSKEY_CANCELLED');
    expect(errorMessageKey(unsupported)).toBe('errors.PASSKEY_UNSUPPORTED');
  });

  it('trusts only known envelope codes', () => {
    expect(codeFromResponse(403, 'ADMIN_PERMISSION_DENIED')).toBe('ADMIN_PERMISSION_DENIED');
    expect(codeFromResponse(403, 'MADE_UP')).toBe('FORBIDDEN');
  });

  it('reads a string details.reason only', () => {
    const refused = new ApiError('ADMIN_REFUND_REFUSED', 'x', 409, undefined, {
      reason: 'provider_not_supported',
    });
    expect(detailsReasonOf(refused)).toBe('provider_not_supported');
    expect(detailsReasonOf(new ApiError('CONFLICT', 'x', 409, undefined, { reason: 3 }))).toBe(
      undefined,
    );
    expect(detailsReasonOf(new Error('x'))).toBeUndefined();
  });
});
