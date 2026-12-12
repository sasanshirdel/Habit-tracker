/**
 * Security headers of the admin console (backlog P10-06, ADR-0089; web baseline ADR-0011).
 *
 * Stricter than the customer web app: the console is never indexed, cached, framed or embedded,
 * sends no referrer, and allows no powerful feature except WebAuthn on its own origin.
 *
 * - The Content-Security-Policy is per request (a fresh nonce) and set by `proxy.ts`.
 * - Every other header is static and set for all paths in `next.config.ts` → `headers()`.
 *
 * Pure functions (no Next.js imports): unit-tested and shared by both places.
 */

export interface CspOptions {
  /** Base64 nonce, unique per request. */
  nonce: string;
  /** `next dev` needs `'unsafe-eval'` (React debugging), inline styles and the HMR websocket. */
  isDev: boolean;
  /** Origins the browser may `fetch` besides its own (the admin API). */
  connectSrc?: readonly string[];
}

/**
 * Strict CSP: scripts only with this request's nonce (`'strict-dynamic'` lets them load their
 * chunks); no inline or injected scripts, no plugins, no framing, no workers, no manifest, no
 * foreign forms or base URL. Inline `style="…"` attributes are allowed (`style-src-attr`) because
 * the UI primitives position popovers with them and an attribute cannot run code.
 */
export function buildContentSecurityPolicy({ nonce, isDev, connectSrc = [] }: CspOptions): string {
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(nonce)) throw new Error('CSP nonce must be base64.');
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      ...(isDev ? ["'unsafe-eval'"] : []),
    ],
    'style-src': ["'self'", isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`],
    'style-src-attr': ["'unsafe-inline'"],
    'img-src': ["'self'", 'data:'],
    'font-src': ["'self'"],
    'connect-src': ["'self'", ...connectSrc, ...(isDev ? ['ws:'] : [])],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
    'frame-src': ["'none'"],
    'manifest-src': ["'none'"],
    'worker-src': ["'none'"],
  };
  const policy = Object.entries(directives).map(([name, values]) => `${name} ${values.join(' ')}`);
  if (!isDev) policy.push('upgrade-insecure-requests');
  return policy.join('; ');
}

/** 128-bit random nonce, base64 (Web Crypto: available in the Node.js and edge runtimes). */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Origin of the admin API for `connect-src`, from `NEXT_PUBLIC_ADMIN_API_BASE_URL`. Nothing for a
 * missing or invalid value (then only same-origin requests are allowed — fail closed).
 */
export function apiOrigin(apiBaseUrl: string | undefined): string[] {
  if (!apiBaseUrl) return [];
  try {
    const url = new URL(apiBaseUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? [url.origin] : [];
  } catch {
    return [];
  }
}

/** `X-Robots-Tag`: the console must never appear in a search index or an archive. */
export const ROBOTS_HEADER_VALUE = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

/** Static headers for every admin response (set in `next.config.ts`). */
export const ADMIN_SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = Object.freeze([
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  // No referrer at all: admin URLs (filters, enrolment pages) never leak to another origin.
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'Origin-Agent-Cluster', value: '?1' },
  { key: 'X-DNS-Prefetch-Control', value: 'off' },
  { key: 'X-Permitted-Cross-Domain-Policies', value: 'none' },
  { key: 'X-Robots-Tag', value: ROBOTS_HEADER_VALUE },
  // Admin pages show account data: never stored by the browser or a shared cache.
  { key: 'Cache-Control', value: 'no-store, max-age=0' },
  // Every powerful feature off, except WebAuthn (passkeys) for this origin only (ADR-0088).
  {
    key: 'Permissions-Policy',
    value:
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), ' +
      'browsing-topics=(), clipboard-read=(), ' +
      'publickey-credentials-get=(self), publickey-credentials-create=(self)',
  },
]);
