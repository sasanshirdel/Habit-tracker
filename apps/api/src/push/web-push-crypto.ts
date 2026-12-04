import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';

/**
 * Web Push message encryption and VAPID on `node:crypto` only (backlog P8-05, ADR-0071) — no
 * `web-push` dependency.
 *
 * - **RFC 8291** (Message Encryption for Web Push) over **RFC 8188** `aes128gcm`: an ephemeral
 *   P-256 key pair per message, ECDH with the subscription's `p256dh`, HKDF-SHA-256 keyed with the
 *   subscription's `auth` secret, AES-128-GCM, one record with the `0x02` delimiter, and the
 *   `salt ‖ rs ‖ idlen ‖ keyid` header. Tested against the RFC 8291 Appendix A vector.
 * - **RFC 8292** (VAPID): an ES256 JWT (`aud` = the push service origin, `exp` ≤ 24 h, `sub` =
 *   `mailto:` / `https:` contact) signed with the server's P-256 key; `crypto.sign` with
 *   `dsaEncoding: 'ieee-p1363'` yields the raw `r ‖ s` JOSE wants (no DER to unwrap by hand).
 *
 * Keys use the formats browsers and other servers use: the public key is the 65-byte uncompressed
 * point, the private key the 32-byte scalar, both base64url without padding.
 */

export const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/** Strict base64url (no padding, no whitespace, no `+` or `/`) → bytes; throws when malformed. */
export function fromBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new TypeError('Not base64url');
  return Buffer.from(value, 'base64url');
}

/** RFC 8188 record size used for every message (one record; the payload limit is far below). */
export const RECORD_SIZE = 4096;
const TAG_LENGTH = 16;
const HEADER_LENGTH = 16 + 4 + 1 + 65;

function hmac(key: Uint8Array, ...data: Uint8Array[]): Buffer {
  const h = createHmac('sha256', key);
  for (const d of data) h.update(d);
  return h.digest();
}

/** HKDF-Expand for one block (every length here is ≤ 32 bytes). */
const expand = (prk: Uint8Array, info: Uint8Array, length: number): Buffer =>
  hmac(prk, info, Buffer.from([1])).subarray(0, length);

/** A P-256 public key: 65 bytes, uncompressed (`0x04 ‖ x ‖ y`) and on the curve. */
export function isP256PublicKey(bytes: Uint8Array): boolean {
  if (bytes.length !== 65 || bytes[0] !== 0x04) return false;
  try {
    // Throws for a point that is not on the curve.
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: toBase64Url(bytes.subarray(1, 33)),
        y: toBase64Url(bytes.subarray(33, 65)),
      },
      format: 'jwk',
    });
    return true;
  } catch {
    return false;
  }
}

export interface EncryptInput {
  plaintext: Uint8Array;
  /** The subscription's `keys.p256dh` (user agent public key, 65 bytes). */
  uaPublic: Uint8Array;
  /** The subscription's `keys.auth` (16 bytes). */
  authSecret: Uint8Array;
  /** Tests only: fixed values for the known-answer vector. Random per message otherwise. */
  salt?: Uint8Array;
  asPrivate?: Uint8Array;
  /** Extra zero bytes after the delimiter, to hide the exact length. Default 0. */
  padding?: number;
}

/** RFC 8291 `aes128gcm` body: header and one encrypted record. */
export function encryptPayload(input: EncryptInput): Buffer {
  const { uaPublic, authSecret } = input;
  if (!isP256PublicKey(uaPublic)) throw new TypeError('Invalid p256dh key');
  if (authSecret.length !== 16) throw new TypeError('Invalid auth secret');
  const padding = input.padding ?? 0;
  if (input.plaintext.length + 1 + padding + TAG_LENGTH > RECORD_SIZE - HEADER_LENGTH) {
    throw new RangeError('Payload too large for one record');
  }
  const ecdh = createECDH('prime256v1');
  if (input.asPrivate) ecdh.setPrivateKey(input.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = input.salt ?? randomBytes(16);
  if (salt.length !== 16) throw new TypeError('Invalid salt');

  // RFC 8291 §3.3–3.4.
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = expand(prkKey, keyInfo, 32);
  // RFC 8188 §2.2–2.3.
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const record = Buffer.concat([input.plaintext, Buffer.from([0x02]), Buffer.alloc(padding)]);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

/** A VAPID key pair in the base64url formats `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` use. */
export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

/** A fresh P-256 key pair (`pnpm --filter @habit/api push:vapid-keys`, and tests). */
export function generateVapidKeys(): VapidKeyPair {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = fromBase64Url(jwk.x ?? '');
  const y = fromBase64Url(jwk.y ?? '');
  return {
    publicKey: toBase64Url(Buffer.concat([Buffer.from([0x04]), x, y])),
    privateKey: jwk.d ?? '',
  };
}

/**
 * The private key object for a base64url public point and scalar. Throws (without echoing either
 * value) when they are malformed or do not belong together.
 */
export function vapidPrivateKeyObject(publicKey: string, privateKey: string): KeyObject {
  const point = fromBase64Url(publicKey);
  const d = fromBase64Url(privateKey);
  if (!isP256PublicKey(point)) throw new TypeError('VAPID public key is not a P-256 point');
  if (d.length !== 32) throw new TypeError('VAPID private key is not a 32-byte P-256 scalar');
  const derived = createECDH('prime256v1');
  derived.setPrivateKey(d);
  if (!derived.getPublicKey().equals(point)) {
    throw new TypeError('VAPID private key does not match the public key');
  }
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: toBase64Url(d),
      x: toBase64Url(point.subarray(1, 33)),
      y: toBase64Url(point.subarray(33, 65)),
    },
    format: 'jwk',
  });
  return key;
}

export interface VapidClaims {
  /** The push service origin (`https://fcm.googleapis.com`). */
  audience: string;
  /** `mailto:` or `https:` contact of the application server operator. */
  subject: string;
  /** Seconds since the epoch; RFC 8292 allows at most 24 h ahead. */
  expiresAt: number;
}

/** RFC 8292 §2: an ES256-signed JWT. */
export function createVapidJwt(claims: VapidClaims, key: KeyObject): string {
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = toBase64Url(
    Buffer.from(
      JSON.stringify({ aud: claims.audience, exp: claims.expiresAt, sub: claims.subject }),
    ),
  );
  const signingInput = `${header}.${body}`;
  const signature = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${toBase64Url(signature)}`;
}

/** RFC 8292 §3: `Authorization: vapid t=<jwt>, k=<public key>`. */
export function vapidAuthorization(jwt: string, publicKey: string): string {
  return `vapid t=${jwt}, k=${publicKey}`;
}
