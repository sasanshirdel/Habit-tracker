import { adminApi } from '@/lib/api/admin-api';
import type { AuthenticationResponseJSON, RequestOptionsJSON } from '@/lib/webauthn/webauthn';
import { getPasskeyAssertion } from '@/lib/webauthn/webauthn';

/** Asks the API for a challenge (`sign_in` or `step_up`) and signs it with a passkey. */
export async function passkeyAssertion(
  purpose: 'sign_in' | 'step_up',
): Promise<AuthenticationResponseJSON> {
  const options = await adminApi.post<RequestOptionsJSON>(
    '/admin/mfa/passkeys/authentication/options',
    { purpose },
  );
  return getPasskeyAssertion(options);
}
