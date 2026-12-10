import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ADMIN_SESSION_COOKIE_NAME } from './admin-session.policy.js';

/**
 * The admin session cookie and the admin CSRF token (backlog P10-01, ADR-0083).
 *
 * Cookie `__Host-admin_session`: `HttpOnly; Secure; SameSite=Strict; Path=/`, no `Domain` (the
 * `__Host-` prefix forbids it, so no sibling subdomain can set or overwrite it). Its name differs
 * from the customer `__Host-session`, and each domain reads only its own cookie — a request that
 * carries both is a customer request on customer routes and an admin request on admin routes,
 * never both. `Max-Age` is the session's hard end (absolute or MFA-pending), never longer.
 *
 * CSRF token: `base64url(HMAC-SHA256(key = admin session token, "habit/admin-csrf/v1"))` — the
 * customer construction (ADR-0019) with its own context string, so a customer CSRF token is never
 * valid on the admin API and vice versa, even if a token value were somehow shared.
 */

export function readAdminSessionCookie(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== ADMIN_SESSION_COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    return value.length > 0 && value.length <= 256 ? value : undefined;
  }
  return undefined;
}

function serialize(value: string, maxAgeSeconds: number): string {
  return [
    `${ADMIN_SESSION_COOKIE_NAME}=${value}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
  ].join('; ');
}

/** Sets the cookie for a new admin session token, valid until `expiresAt` at the latest. */
export function setAdminSessionCookie(
  res: ServerResponse,
  token: string,
  expiresAt: Date,
  now = new Date(),
): void {
  const seconds = Math.max(1, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
  res.setHeader('Set-Cookie', serialize(token, seconds));
}

/** Tells the browser to delete the admin cookie (same attributes, `Max-Age=0`). */
export function clearAdminSessionCookie(res: ServerResponse): void {
  res.setHeader('Set-Cookie', serialize('', 0));
}

const ADMIN_CSRF_CONTEXT = 'habit/admin-csrf/v1';

/** 32-byte HMAC → 43 base64url characters. */
export const ADMIN_CSRF_TOKEN_LENGTH = 43;

export function adminCsrfTokenFor(sessionToken: string): string {
  return createHmac('sha256', Buffer.from(sessionToken, 'utf8'))
    .update(ADMIN_CSRF_CONTEXT)
    .digest('base64url');
}

/** Constant-time comparison of a presented header value with the expected admin token. */
export function adminCsrfTokenMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== 'string' || presented.length !== ADMIN_CSRF_TOKEN_LENGTH) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
