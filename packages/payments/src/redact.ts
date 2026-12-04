/**
 * Payload redaction (ADR-0077 §9, SECURITY.md "Payments"). We never log a card number (PAN), CVV,
 * expiry, cardholder name, phone, e-mail, token or signature — and we never log raw provider
 * payloads at all. Where a provider object must be inspected in a log (support/debug), pass it
 * through {@link redactPaymentPayload} first: sensitive keys are replaced, digit runs that look
 * like a PAN are masked, and depth/size are bounded.
 */
const SENSITIVE_KEY =
  /(pan|card|cvv|cvc|cvv2|expiry|exp_?(month|year)|holder|name|email|e_?mail|phone|mobile|mobile_?number|token|secret|password|signature|authorization|api_?key|merchant_?id|iban|sheba|account)/i;
const PAN_LIKE = /\b\d(?:[ -]?\d){11,18}\b/g;
const MAX_DEPTH = 6;
const MAX_KEYS = 50;

export const REDACTED = '[redacted]';

export function maskPanLike(text: string): string {
  return text.replace(PAN_LIKE, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 12 ? `[pan:****${digits.slice(-4)}]` : match;
  });
}

export function redactPaymentPayload(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (typeof value === 'string') return maskPanLike(value);
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && String(Math.abs(value)).length >= 12
      ? maskPanLike(String(value))
      : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_KEYS).map((item) => redactPaymentPayload(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, MAX_KEYS)) {
    out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactPaymentPayload(item, depth + 1);
  }
  return out;
}
