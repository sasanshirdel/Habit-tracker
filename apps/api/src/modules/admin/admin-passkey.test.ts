import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { describe, expect, it } from 'vitest';
import { SoftAuthenticator, cbor } from '../../../test/support/soft-authenticator.js';
import { adminEnvProblems } from '../../config/env.js';
import {
  adminMfaVerifyBodySchema,
  adminPasskeyRegistrationBodySchema,
  adminStepUpBodySchema,
} from './admin.schemas.js';

// Unit (P10-03, ADR-0088): the pinned WebAuthn library accepts the test suite's software
// authenticator (so integration tests exercise real verification), refuses what an attacker or a
// broken client would send, the env cross-checks bind the RP id to the admin origins, and the
// request schemas accept the browser's JSON shapes only.

const RP_ID = 'admin.example.test';
const ORIGIN = 'https://admin.example.test';
const challenge = Buffer.alloc(32, 7).toString('base64url');

async function register(auth: SoftAuthenticator, opts = {}) {
  return verifyRegistrationResponse({
    response: auth.register({ challenge }, opts) as RegistrationResponseJSON,
    expectedChallenge: challenge,
    expectedOrigin: [ORIGIN],
    expectedRPID: RP_ID,
    requireUserVerification: true,
  });
}

describe('software authenticator × @simplewebauthn/server', () => {
  it('encodes CBOR like RFC 8949 (spot checks)', () => {
    expect(cbor(0).toString('hex')).toBe('00');
    expect(cbor(-7).toString('hex')).toBe('26');
    expect(cbor(500).toString('hex')).toBe('1901f4');
    expect(cbor('none').toString('hex')).toBe('646e6f6e65');
    expect(cbor(new Uint8Array([1, 2])).toString('hex')).toBe('420102');
  });

  it('registers with attestation none and user verification', async () => {
    const auth = new SoftAuthenticator(RP_ID, ORIGIN);
    const result = await register(auth);
    expect(result.verified).toBe(true);
    expect(result.registrationInfo?.fmt).toBe('none');
    expect(result.registrationInfo?.userVerified).toBe(true);
    expect(result.registrationInfo?.credential.id).toBe(auth.id);
  });

  it('refuses a registration from another origin, RP id or without user verification', async () => {
    const auth = new SoftAuthenticator(RP_ID, ORIGIN);
    await expect(register(auth, { origin: 'https://evil.example' })).rejects.toThrow();
    await expect(register(auth, { rpId: 'evil.example' })).rejects.toThrow();
    await expect(register(auth, { userVerified: false })).rejects.toThrow();
    await expect(
      register(auth, { challenge: Buffer.alloc(32).toString('base64url') }),
    ).rejects.toThrow();
  });

  it('verifies an assertion signed by the registered key, and only that', async () => {
    const auth = new SoftAuthenticator(RP_ID, ORIGIN);
    const registered = await register(auth);
    const credential = registered.registrationInfo!.credential;
    const verify = (response: object, counter = 0) =>
      verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: [ORIGIN],
        expectedRPID: RP_ID,
        requireUserVerification: true,
        credential: { ...credential, counter },
      });
    const ok = await verify(auth.authenticate({ challenge }));
    expect(ok.verified).toBe(true);
    expect(ok.authenticationInfo.newCounter).toBe(1);
    // Another key cannot sign for this credential.
    const other = new SoftAuthenticator(RP_ID, ORIGIN);
    const forged = { ...other.authenticate({ challenge }), id: auth.id, rawId: auth.id };
    expect((await verify(forged).catch(() => ({ verified: false }))).verified).toBe(false);
    await expect(
      verify(auth.authenticate({ challenge }, { origin: 'https://evil.example' })),
    ).rejects.toThrow();
    await expect(
      verify(auth.authenticate({ challenge }, { userVerified: false })),
    ).rejects.toThrow();
  });
});

describe('passkey env cross-checks (ADMIN_WEBAUTHN_RP_ID)', () => {
  const base = {
    CORS_ORIGINS: ['https://app.example.test'],
    ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: 15,
    ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: 480,
  };

  it('accepts admin origins on the RP id or below it', () => {
    expect(
      adminEnvProblems({ ...base, ADMIN_CORS_ORIGINS: [ORIGIN], ADMIN_WEBAUTHN_RP_ID: RP_ID }),
    ).toEqual([]);
    expect(
      adminEnvProblems({
        ...base,
        ADMIN_CORS_ORIGINS: ['https://ops.admin.example.test'],
        ADMIN_WEBAUTHN_RP_ID: 'example.test',
      }),
    ).toEqual([]);
    expect(
      adminEnvProblems({
        ...base,
        ADMIN_CORS_ORIGINS: ['http://admin.localhost:3100'],
        ADMIN_WEBAUTHN_RP_ID: 'admin.localhost',
      }),
    ).toEqual([]);
  });

  it('refuses an origin outside the RP id, plain http off localhost, or no origins', () => {
    expect(
      adminEnvProblems({
        ...base,
        ADMIN_CORS_ORIGINS: ['https://evil.example'],
        ADMIN_WEBAUTHN_RP_ID: RP_ID,
      }),
    ).toEqual(['ADMIN_CORS_ORIGINS: every origin must be on ADMIN_WEBAUTHN_RP_ID or below it']);
    expect(
      adminEnvProblems({
        ...base,
        ADMIN_CORS_ORIGINS: ['http://admin.example.test'],
        ADMIN_WEBAUTHN_RP_ID: RP_ID,
      }),
    ).toEqual(['ADMIN_CORS_ORIGINS: passkeys need https origins (http only on localhost)']);
    expect(
      adminEnvProblems({ ...base, ADMIN_CORS_ORIGINS: [], ADMIN_WEBAUTHN_RP_ID: RP_ID }),
    ).toEqual(['ADMIN_WEBAUTHN_RP_ID: needs ADMIN_CORS_ORIGINS (the accepted passkey origins)']);
    // Unset RP id: passkeys are simply unavailable, nothing to check.
    expect(adminEnvProblems({ ...base, ADMIN_CORS_ORIGINS: ['https://evil.example'] })).toEqual([]);
  });
});

describe('passkey request schemas', () => {
  const auth = new SoftAuthenticator(RP_ID, ORIGIN);

  it('accepts the browser JSON of create() and get()', () => {
    expect(
      adminPasskeyRegistrationBodySchema.safeParse({
        response: auth.register({ challenge }),
        name: 'Laptop',
      }).success,
    ).toBe(true);
    const assertion = auth.authenticate({ challenge });
    expect(
      adminMfaVerifyBodySchema.safeParse({ method: 'passkey', response: assertion }).success,
    ).toBe(true);
    expect(
      adminStepUpBodySchema.safeParse({ method: 'passkey', response: assertion }).success,
    ).toBe(true);
    expect(adminStepUpBodySchema.safeParse({ code: '123456' }).success).toBe(true);
  });

  it('refuses mixed, oversized or non-base64url input', () => {
    const assertion = auth.authenticate({ challenge });
    expect(adminMfaVerifyBodySchema.safeParse({ method: 'passkey', code: '123456' }).success).toBe(
      false,
    );
    expect(
      adminMfaVerifyBodySchema.safeParse({ method: 'totp', response: assertion }).success,
    ).toBe(false);
    expect(
      adminMfaVerifyBodySchema.safeParse({
        method: 'passkey',
        response: { ...assertion, rawId: 'not base64url!' },
      }).success,
    ).toBe(false);
    expect(
      adminPasskeyRegistrationBodySchema.safeParse({
        response: auth.register({ challenge }),
        name: 'x'.repeat(65),
      }).success,
    ).toBe(false);
  });
});
