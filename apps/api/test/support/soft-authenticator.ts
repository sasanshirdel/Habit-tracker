import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * A software WebAuthn authenticator for tests (P10-03, ADR-0088): an ES256 (P-256) key pair from
 * `node:crypto` that answers `navigator.credentials.create()` with attestation `none` and
 * `navigator.credentials.get()` with a signed assertion, producing the same JSON a browser's
 * `PublicKeyCredential.toJSON()` sends. Knobs let a test forge what an attacker or a broken
 * client would send: another origin or RP id, no user verification, any signature counter.
 * No dependency: a minimal CBOR encoder covers the attestation object and the COSE key.
 */

type Cbor = number | string | Uint8Array | Map<number | string, Cbor> | Cbor[];

function head(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(length, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(length, 1);
  return b;
}

/** Deterministic CBOR (RFC 8949) for the few types WebAuthn needs. */
export function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const parts: Buffer[] = [head(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v));
  return Buffer.concat(parts);
}

const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest();

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

export interface CeremonyOptions {
  /** The origin the "browser" reports (default: the authenticator's origin). */
  origin?: string;
  /** The RP id the authenticator hashes (default: the authenticator's RP id). */
  rpId?: string;
  /** Whether the user was verified (default true). */
  userVerified?: boolean;
  /** Override the challenge (base64url) the client signs. */
  challenge?: string;
  /** The signature counter to report (default: the next value). */
  counter?: number;
}

export interface RegistrationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports: string[];
  };
  clientExtensionResults: Record<string, never>;
}

export interface AuthenticationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  clientExtensionResults: Record<string, never>;
}

export class SoftAuthenticator {
  readonly credentialId: Buffer = randomBytes(32);
  private readonly privateKey: KeyObject;
  private readonly cosePublicKey: Buffer;
  /** The last counter this authenticator reported. */
  counter = 0;

  constructor(
    readonly rpId: string,
    readonly origin: string,
    private readonly options: { backupEligible?: boolean; useCounter?: boolean } = {},
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.cosePublicKey = cbor(
      new Map<number, Cbor>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
  }

  get id(): string {
    return b64url(this.credentialId);
  }

  private flags(userVerified: boolean): number {
    let flags = FLAG_UP | (userVerified ? FLAG_UV : 0);
    if (this.options.backupEligible) flags |= FLAG_BE | FLAG_BS;
    return flags;
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  }

  /** Answers registration options (`{ challenge }` at least) like `credentials.create()`. */
  register(options: { challenge: string }, opts: CeremonyOptions = {}): RegistrationJSON {
    const clientDataJSON = this.clientData(
      'webauthn.create',
      opts.challenge ?? options.challenge,
      opts.origin ?? this.origin,
    );
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(opts.counter ?? 0);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      sha256(opts.rpId ?? this.rpId),
      Buffer.from([this.flags(opts.userVerified ?? true) | FLAG_AT]),
      counter,
      Buffer.alloc(16), // AAGUID: zero for attestation `none`
      idLength,
      this.credentialId,
      this.cosePublicKey,
    ]);
    const attestationObject = cbor(
      new Map<string, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  /** Answers authentication options like `credentials.get()` (counter +1 unless overridden). */
  authenticate(options: { challenge: string }, opts: CeremonyOptions = {}): AuthenticationJSON {
    const clientDataJSON = this.clientData(
      'webauthn.get',
      opts.challenge ?? options.challenge,
      opts.origin ?? this.origin,
    );
    const next =
      opts.counter ?? (this.options.useCounter === false ? 0 : (this.counter = this.counter + 1));
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(next);
    const authData = Buffer.concat([
      sha256(opts.rpId ?? this.rpId),
      Buffer.from([this.flags(opts.userVerified ?? true)]),
      counter,
    ]);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), {
      key: this.privateKey,
      dsaEncoding: 'der',
    });
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
      clientExtensionResults: {},
    };
  }
}
