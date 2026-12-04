import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { fromBase64Url, toBase64Url } from './web-push-crypto.js';

/**
 * Test helpers (backlog P8-05, ADR-0071): the **user agent** side of RFC 8291, so unit and
 * integration tests can create a subscription key pair and decrypt what the server sent. Not
 * used by production code.
 */

export interface TestSubscriptionKeys {
  /** base64url, as `PushSubscription.toJSON().keys` gives them. */
  p256dh: string;
  auth: string;
  /** The user agent private key (base64url) that decrypts the messages. */
  privateKey: string;
}

export function createTestSubscriptionKeys(): TestSubscriptionKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: toBase64Url(ecdh.getPublicKey()),
    auth: toBase64Url(randomBytes(16)),
    privateKey: toBase64Url(ecdh.getPrivateKey()),
  };
}

const hmac = (key: Uint8Array, ...data: Uint8Array[]) => {
  const h = createHmac('sha256', key);
  for (const d of data) h.update(d);
  return h.digest();
};
const expand = (prk: Uint8Array, info: Uint8Array, length: number) =>
  hmac(prk, info, Buffer.from([1])).subarray(0, length);

/** Decrypts an `aes128gcm` Web Push body with the subscription's private key and auth secret. */
export function decryptTestPayload(body: Uint8Array, keys: TestSubscriptionKeys): Buffer {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const rs = buf.readUInt32BE(16);
  const idlen = buf.readUInt8(20);
  const asPublic = buf.subarray(21, 21 + idlen);
  const ciphertext = buf.subarray(21 + idlen);
  if (ciphertext.length > rs) throw new Error('More than one record');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(fromBase64Url(keys.privateKey));
  const uaPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(asPublic);
  const prkKey = hmac(fromBase64Url(keys.auth), secret);
  const ikm = expand(
    prkKey,
    Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]),
    32,
  );
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const record = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // Strip padding zeros and the 0x02 last-record delimiter.
  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) end -= 1;
  if (record[end] !== 0x02) throw new Error('Missing last-record delimiter');
  return record.subarray(0, end);
}
