import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AdminMfaEncryptionKey } from '../../config/admin-mfa-env.js';

/**
 * Encryption at rest of admin TOTP secrets (backlog P10-03, ADR-0084): AES-256-GCM with the
 * `ADMIN_MFA_ENCRYPTION_KEY`, a fresh 96-bit IV per secret and the admin identity id as
 * additional authenticated data, so a ciphertext copied onto another admin's row fails to open.
 * Layout: `0x01` (format version) ‖ IV (12) ‖ ciphertext ‖ tag (16).
 */
const VERSION = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AAD_PREFIX = 'habit/admin-totp/v1:';

export function sealTotpSecret(
  key: AdminMfaEncryptionKey,
  adminId: string,
  secret: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key.reveal(), iv);
  cipher.setAAD(Buffer.from(AAD_PREFIX + adminId, 'utf8'));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()]));
}

/** Opens a sealed secret; `null` when the format, key or admin does not match. */
export function openTotpSecret(
  key: AdminMfaEncryptionKey,
  adminId: string,
  sealed: Uint8Array,
): Buffer | null {
  const data = Buffer.from(sealed);
  if (data.length < 1 + IV_BYTES + 1 + TAG_BYTES || data[0] !== VERSION) return null;
  try {
    const iv = data.subarray(1, 1 + IV_BYTES);
    const tag = data.subarray(data.length - TAG_BYTES);
    const body = data.subarray(1 + IV_BYTES, data.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key.reveal(), iv);
    decipher.setAAD(Buffer.from(AAD_PREFIX + adminId, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}
