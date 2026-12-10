import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * TOTP (RFC 6238 over RFC 4226 HOTP) for admin MFA (backlog P10-03, ADR-0084): HMAC-SHA1,
 * 30-second steps, 6 digits, a 160-bit random secret — the parameters every authenticator app
 * supports. Verification accepts the current step and one step either side (clock drift) and only
 * steps **after** the last accepted one, so a code can never be used twice (replay protection;
 * the caller stores the returned step). Pure functions; no I/O.
 */
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps accepted either side of the current one. */
export const TOTP_WINDOW = 1;
/** RFC 4226 §4 recommends 160 bits. */
export const TOTP_SECRET_BYTES = 20;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding (what `otpauth://` URIs carry). */
export function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes RFC 4648 base32 (case-insensitive, padding optional); `null` when malformed. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]*$/.test(clean)) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh random TOTP secret. */
export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** RFC 4226 HOTP value for a counter (HMAC-SHA1, dynamic truncation), zero-padded. */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new RangeError('invalid counter');
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The RFC 6238 time step of an instant (Unix time / 30 s, T0 = 0). */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

/** The TOTP code of an instant. */
export function totpAt(secret: Uint8Array, nowMs: number, digits = TOTP_DIGITS): string {
  return hotp(secret, totpStep(nowMs), digits);
}

/** Whether `code` has the shape of a TOTP code (exactly 6 ASCII digits). */
export function isTotpCodeShape(code: unknown): code is string {
  return typeof code === 'string' && /^[0-9]{6}$/.test(code);
}

/**
 * Checks a submitted code against the steps `current - 1 … current + 1` that are later than
 * `lastStep` (the last step accepted for this secret, `null` if none). Returns the matching step
 * — which the caller must store as the new `lastStep` — or `null`. Every candidate is compared in
 * constant time, whether or not an earlier one matched.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: unknown,
  nowMs: number,
  lastStep: number | null,
): number | null {
  if (!isTotpCodeShape(code)) return null;
  const submitted = Buffer.from(code, 'ascii');
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step++) {
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step), 'ascii');
    const equal = timingSafeEqual(expected, submitted);
    if (equal && matched === null && (lastStep === null || step > lastStep)) matched = step;
  }
  return matched;
}

/**
 * The `otpauth://` provisioning URI for authenticator apps. The account label is fixed
 * (`admin`): the URI is shown before MFA, when the session has not proven who it is, so it names
 * no address.
 */
export function totpProvisioningUri(secret: Uint8Array, issuer = 'Habit Admin'): string {
  const label = `${encodeURIComponent(issuer)}:admin`;
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
}
