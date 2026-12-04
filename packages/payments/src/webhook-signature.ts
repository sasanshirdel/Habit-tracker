import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Generic webhook signatures (backlog P9-07, ADR-0078 §2): HMAC-SHA256 over `"<t>.<rawBody>"`,
 * carried in one header as `t=<unix seconds>,v1=<hex>[,v1=<hex>…]` — the **Stripe-Signature
 * scheme**, so the international adapter (Stripe, chosen by the owner on 2026-12-05) can reuse it
 * unchanged and the fake already speaks it. Several `v1` values are allowed (the provider signs
 * with old and new secrets during a rotation); several of *our* secrets are allowed too (we
 * accept old and new while rotating). Unknown schemes (`v0=`…) are ignored, like Stripe does.
 *
 * Replay protection: the timestamp is signed, and an event whose `t` is more than
 * `toleranceSeconds` (default 300, Stripe's default) away from now — in the past **or** the
 * future — is rejected. Duplicates inside the window are stopped by the persisted
 * `(provider, provider_event_id)` dedupe (ADR-0078 §4), not here.
 *
 * Comparison is constant-time (`timingSafeEqual` on equal-length digests). The result names only
 * a reason code — never the header, the secret, the expected digest or the body.
 *
 * Zarinpal (the Iranian gateway chosen on 2026-12-05) has **no signed webhooks** at all: it is
 * redirect + server-side `PaymentVerification`, so it never uses this helper (ADR-0078 §6).
 */
export const WEBHOOK_SIGNATURE_SCHEME = 'v1';
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
/** Minimum length of a webhook signing secret we generate or accept from configuration. */
export const MIN_WEBHOOK_SECRET_LENGTH = 32;
/** A header longer than this is malformed (bounded parsing; a few rotations' worth of v1s). */
const MAX_HEADER_LENGTH = 1024;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

export type WebhookSignatureFailure =
  | 'missing_header'
  | 'malformed_header'
  | 'no_signature'
  | 'timestamp_out_of_tolerance'
  | 'signature_mismatch';

export type WebhookSignatureResult =
  | { readonly ok: true; readonly timestamp: number }
  | { readonly ok: false; readonly reason: WebhookSignatureFailure };

export interface SignWebhookInput {
  readonly secret: string;
  readonly payload: string;
  /** Unix seconds. */
  readonly timestamp: number;
}

/** `hex(HMAC-SHA256(secret, "<t>.<payload>"))`. */
export function computeWebhookSignature(input: SignWebhookInput): string {
  return createHmac('sha256', input.secret)
    .update(`${input.timestamp}.${input.payload}`, 'utf8')
    .digest('hex');
}

/** The header value `t=<unix>,v1=<hex>` (Stripe-Signature format). */
export function signWebhookPayload(input: SignWebhookInput): string {
  return `t=${input.timestamp},${WEBHOOK_SIGNATURE_SCHEME}=${computeWebhookSignature(input)}`;
}

export interface ParsedSignatureHeader {
  readonly timestamp: number;
  readonly signatures: readonly string[];
}

/** Parses `t=…,v1=…[,v1=…]`; `null` when malformed. Unknown schemes are skipped. */
export function parseSignatureHeader(header: string): ParsedSignatureHeader | null {
  if (header.length === 0 || header.length > MAX_HEADER_LENGTH) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (timestamp !== null || !/^\d{1,12}$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === WEBHOOK_SIGNATURE_SCHEME) {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null) return null;
  return { timestamp, signatures };
}

export interface VerifyWebhookSignatureInput {
  /** Our signing secret(s); several while rotating. Empty → always `signature_mismatch`. */
  readonly secrets: readonly string[];
  /** The raw request body exactly as received (never re-serialised JSON). */
  readonly payload: string;
  readonly header: string | undefined;
  readonly toleranceSeconds?: number;
  /** Clock (ms since epoch). */
  readonly now?: () => number;
}

export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): WebhookSignatureResult {
  const { header } = input;
  if (typeof header !== 'string' || header.trim() === '') {
    return { ok: false, reason: 'missing_header' };
  }
  const parsed = parseSignatureHeader(header);
  if (parsed === null) return { ok: false, reason: 'malformed_header' };
  const candidates = parsed.signatures.filter((s) => HEX_SHA256.test(s));
  if (candidates.length === 0) return { ok: false, reason: 'no_signature' };
  const tolerance = input.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now ?? Date.now)() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }
  let matched = false;
  for (const secret of input.secrets) {
    if (secret.length === 0) continue;
    const expected = Buffer.from(
      computeWebhookSignature({ secret, payload: input.payload, timestamp: parsed.timestamp }),
      'hex',
    );
    for (const candidate of candidates) {
      // Both are 32 bytes (HEX_SHA256 above), so timingSafeEqual never throws; keep looping so
      // the time does not depend on which candidate matched.
      if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) matched = true;
    }
  }
  return matched
    ? { ok: true, timestamp: parsed.timestamp }
    : { ok: false, reason: 'signature_mismatch' };
}
