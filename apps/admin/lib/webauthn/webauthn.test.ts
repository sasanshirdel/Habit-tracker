import { describe, expect, it } from 'vitest';
import {
  authenticationToJSON,
  base64UrlToBuffer,
  bufferToBase64Url,
  registrationToJSON,
  toCreationOptions,
  toRequestOptions,
} from './webauthn';

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

describe('base64url', () => {
  it('round-trips arbitrary bytes without padding', () => {
    for (const length of [0, 1, 2, 3, 31, 32, 33]) {
      const input = new Uint8Array(length).map((_, i) => (i * 37 + 250) % 256);
      const encoded = bufferToBase64Url(input);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(new Uint8Array(base64UrlToBuffer(encoded))).toEqual(input);
    }
  });

  it('uses the URL alphabet', () => {
    expect(bufferToBase64Url(bytes(0xfb, 0xff))).toBe('-_8');
    expect(new Uint8Array(base64UrlToBuffer('-_8'))).toEqual(new Uint8Array([0xfb, 0xff]));
  });

  it('refuses standard base64 and other characters', () => {
    expect(() => base64UrlToBuffer('ab+/')).toThrow();
    expect(() => base64UrlToBuffer('ab==')).toThrow();
  });
});

describe('options JSON → WebAuthn options', () => {
  it('decodes the challenge, user id and excluded credentials of a registration', () => {
    const options = toCreationOptions({
      rp: { id: 'admin.example.com', name: 'Admin' },
      user: { id: 'AQID', name: 'admin', displayName: 'admin' },
      challenge: 'BAUG',
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 120000,
      excludeCredentials: [{ id: 'Bwg', type: 'public-key', transports: ['internal'] }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
    });
    expect(new Uint8Array(options.challenge as ArrayBuffer)).toEqual(new Uint8Array([4, 5, 6]));
    expect(new Uint8Array(options.user.id as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(options.excludeCredentials?.[0]?.transports).toEqual(['internal']);
    expect(new Uint8Array(options.excludeCredentials?.[0]?.id as ArrayBuffer)).toEqual(
      new Uint8Array([7, 8]),
    );
    expect(options.authenticatorSelection?.userVerification).toBe('required');
    expect(options.attestation).toBe('none');
  });

  it('decodes the challenge and allowed credentials of an assertion', () => {
    const options = toRequestOptions({
      challenge: 'CQo',
      rpId: 'admin.example.com',
      allowCredentials: [{ id: 'Cw', type: 'public-key' }],
      userVerification: 'required',
    });
    expect(new Uint8Array(options.challenge as ArrayBuffer)).toEqual(new Uint8Array([9, 10]));
    expect(options.rpId).toBe('admin.example.com');
    expect(options.allowCredentials).toHaveLength(1);
    expect(options.userVerification).toBe('required');
  });
});

describe('credential → API JSON', () => {
  it('encodes a registration with its transports', () => {
    const json = registrationToJSON({
      id: 'AQ',
      rawId: bytes(1),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: bytes(2),
        attestationObject: bytes(3),
        getTransports: () => ['internal', 'hybrid'],
      } as unknown as AuthenticatorAttestationResponse,
    });
    expect(json).toEqual({
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: 'Ag',
        attestationObject: 'Aw',
        transports: ['internal', 'hybrid'],
      },
      clientExtensionResults: {},
    });
  });

  it('encodes an assertion and leaves out an empty user handle', () => {
    const response = {
      clientDataJSON: bytes(1),
      authenticatorData: bytes(2),
      signature: bytes(3),
      userHandle: null,
    } as unknown as AuthenticatorAssertionResponse;
    const json = authenticationToJSON({ id: 'AQ', rawId: bytes(1), type: 'public-key', response });
    expect(json.response).toEqual({
      clientDataJSON: 'AQ',
      authenticatorData: 'Ag',
      signature: 'Aw',
    });
    expect(json).not.toHaveProperty('authenticatorAttachment');
  });
});
