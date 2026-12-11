/**
 * Browser side of admin passkeys (P10-06, ADR-0089; server ADR-0088) on the platform WebAuthn API
 * only — no `@simplewebauthn/browser` dependency. The server sends the WebAuthn L3 JSON options
 * (`PublicKeyCredentialCreationOptionsJSON` / `…RequestOptionsJSON`, binary fields base64url); this
 * module turns them into the binary options `navigator.credentials` takes and the resulting
 * credential back into the JSON (`PublicKeyCredential.toJSON()` shape) the API validates. Nothing
 * here is secret: the private key never leaves the authenticator.
 */

export function base64UrlToBuffer(value: string): ArrayBuffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new TypeError('Not base64url.');
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function bufferToBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface DescriptorJSON {
  id: string;
  type: 'public-key';
  transports?: string[];
}

export interface CreationOptionsJSON {
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  timeout?: number;
  excludeCredentials?: DescriptorJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
  extensions?: Record<string, unknown>;
}

export interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: DescriptorJSON[];
  userVerification?: UserVerificationRequirement;
  extensions?: Record<string, unknown>;
}

function descriptor(d: DescriptorJSON): PublicKeyCredentialDescriptor {
  return {
    id: base64UrlToBuffer(d.id),
    type: d.type,
    ...(d.transports ? { transports: d.transports as AuthenticatorTransport[] } : {}),
  };
}

export function toCreationOptions(json: CreationOptionsJSON): PublicKeyCredentialCreationOptions {
  return {
    rp: json.rp,
    user: { ...json.user, id: base64UrlToBuffer(json.user.id) },
    challenge: base64UrlToBuffer(json.challenge),
    pubKeyCredParams: json.pubKeyCredParams,
    ...(json.timeout !== undefined ? { timeout: json.timeout } : {}),
    excludeCredentials: (json.excludeCredentials ?? []).map(descriptor),
    ...(json.authenticatorSelection ? { authenticatorSelection: json.authenticatorSelection } : {}),
    ...(json.attestation ? { attestation: json.attestation } : {}),
  };
}

export function toRequestOptions(json: RequestOptionsJSON): PublicKeyCredentialRequestOptions {
  return {
    challenge: base64UrlToBuffer(json.challenge),
    ...(json.timeout !== undefined ? { timeout: json.timeout } : {}),
    ...(json.rpId ? { rpId: json.rpId } : {}),
    allowCredentials: (json.allowCredentials ?? []).map(descriptor),
    ...(json.userVerification ? { userVerification: json.userVerification } : {}),
  };
}

/** Only the response fields the API's schema accepts (`admin.schemas.ts`). */
export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, unknown>;
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, unknown>;
}

interface CredentialLike {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  getClientExtensionResults?: () => AuthenticationExtensionsClientOutputs;
}

function base(credential: CredentialLike) {
  return {
    id: credential.id,
    rawId: bufferToBase64Url(credential.rawId),
    type: 'public-key' as const,
    ...(credential.authenticatorAttachment === 'platform' ||
    credential.authenticatorAttachment === 'cross-platform'
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
    // Extension outputs are not used by the server (none are requested); sent empty.
    clientExtensionResults: {},
  };
}

export function registrationToJSON(
  credential: CredentialLike & { response: AuthenticatorAttestationResponse },
): RegistrationResponseJSON {
  const transports = credential.response.getTransports?.() ?? [];
  return {
    ...base(credential),
    response: {
      clientDataJSON: bufferToBase64Url(credential.response.clientDataJSON),
      attestationObject: bufferToBase64Url(credential.response.attestationObject),
      ...(transports.length ? { transports } : {}),
    },
  };
}

export function authenticationToJSON(
  credential: CredentialLike & { response: AuthenticatorAssertionResponse },
): AuthenticationResponseJSON {
  const { response } = credential;
  return {
    ...base(credential),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      ...(response.userHandle && response.userHandle.byteLength
        ? { userHandle: bufferToBase64Url(response.userHandle) }
        : {}),
    },
  };
}

function failure(name: 'PasskeyCancelled' | 'PasskeyUnsupported'): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

/** Whether this browser can use passkeys at all (secure context + WebAuthn). */
export function passkeysSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.create === 'function'
  );
}

/** Runs `navigator.credentials.create` and returns the API's JSON. Cancel → `PasskeyCancelled`. */
export async function createPasskey(
  options: CreationOptionsJSON,
): Promise<RegistrationResponseJSON> {
  if (!passkeysSupported()) throw failure('PasskeyUnsupported');
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
  } catch {
    throw failure('PasskeyCancelled');
  }
  if (!credential) throw failure('PasskeyCancelled');
  return registrationToJSON(
    credential as PublicKeyCredential & {
      response: AuthenticatorAttestationResponse;
    },
  );
}

/** Runs `navigator.credentials.get` and returns the API's JSON. Cancel → `PasskeyCancelled`. */
export async function getPasskeyAssertion(
  options: RequestOptionsJSON,
): Promise<AuthenticationResponseJSON> {
  if (!passkeysSupported()) throw failure('PasskeyUnsupported');
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
  } catch {
    throw failure('PasskeyCancelled');
  }
  if (!credential) throw failure('PasskeyCancelled');
  return authenticationToJSON(
    credential as PublicKeyCredential & {
      response: AuthenticatorAssertionResponse;
    },
  );
}
