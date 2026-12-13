/**
 * What the admin jobs view may show of a background job (backlog P10-12 part 2, ADR-0093), as pure
 * functions, unit-tested.
 *
 * Job payloads can hold personal data (a user id, an address to email, a token hash), so the view
 * never returns a payload value: only the payload's top-level **key names**. A failure reason is a
 * free-text error message written by a handler or a library and may quote input, so it is reduced
 * to its first line, stripped of control characters, and every e-mail address, URL, UUID, long
 * number, `key=value` secret and long opaque string (tokens, hashes, base64) is replaced by a
 * placeholder before it is clipped to {@link FAILED_REASON_MAX} characters. Stack traces are never
 * returned (BullMQ keeps them in Redis; the view does not read them).
 */

export const FAILED_REASON_MAX = 300;
const PAYLOAD_KEYS_MAX = 20;

const JOB_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const PAYLOAD_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/** `:jobId` of the retry route: BullMQ ids (numeric, deterministic or scheduler ids). */
export const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,99}$/;

const SECRET_KEYWORDS =
  '(?:pass(?:word)?|pwd|secret|token|api[_-]?key|key|auth(?:orization)?|bearer|cookie|session|otp|code|signature|sig)';

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  // `Bearer …` / `Basic …` credentials first, so `Authorization: Bearer x` loses the token too.
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]'],
  // `password=…`, `token: …`, `"secret":"…"` — keep the key, drop the value.
  [new RegExp(`(${SECRET_KEYWORDS}["']?\\s*[=:]\\s*["']?)[^\\s"',;&]+`, 'gi'), '$1[redacted]'],
  [/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/g, '[url]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]'],
  [/[A-Za-z0-9_\-+/=]{24,}/g, '[redacted]'],
  [/\+?\d[\d\s-]{5,}\d/g, '[number]'],
];

/** A failure reason safe to show: first line, redacted, clipped; `null` when there is none. */
export function sanitizeFailedReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const firstLine = reason.split(/\r?\n/, 1)[0] ?? '';
  let text = firstLine.replace(/\p{Cc}/gu, ' ');
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement);
  text = text.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const chars = Array.from(text);
  return chars.length > FAILED_REASON_MAX
    ? `${chars.slice(0, FAILED_REASON_MAX - 1).join('')}…`
    : text;
}

/** The payload's top-level key names (sorted, identifier-like only, at most 20) — never values. */
export function payloadKeysOf(data: unknown): string[] {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return [];
  return Object.keys(data)
    .filter((key) => PAYLOAD_KEY.test(key))
    .sort()
    .slice(0, PAYLOAD_KEYS_MAX);
}

/** A job name safe to show (job definitions use dotted identifiers), else `null`. */
export function safeJobName(name: unknown): string | null {
  return typeof name === 'string' && JOB_NAME.test(name) ? name : null;
}

/** A job id safe to show and to address in the retry route, else `null`. */
export function safeJobId(id: unknown): string | null {
  return typeof id === 'string' && JOB_ID_PATTERN.test(id) ? id : null;
}

/** Epoch milliseconds → ISO-8601, `null` for anything that is not a positive finite number. */
export function isoOf(ms: unknown): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
    ? new Date(ms).toISOString()
    : null;
}
