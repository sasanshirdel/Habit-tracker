import type { EmailUnsubscribeResult } from '@habit/shared-types';
import { publicApi } from '@/lib/api/api';

/**
 * Unsubscribe links of notification emails (backlog P8-06, ADR-0072). The emailed link is
 * `/{locale}/auth/unsubscribe#token=<payload>.<signature>`: the token sits in the URL fragment
 * (never sent to the web server), is read once, removed from the address bar and kept in memory.
 * Opening the link only checks it (`GET`); the user's click unsubscribes (`POST`), so a mail
 * scanner that opens links changes nothing. No sign-in: the token is the only credential.
 */

/** Shape of a token the API signs (base64url payload, `.`, 43-character HMAC). */
const TOKEN = /^[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{43}$/;

/** The token in a location hash (`#token=…`), or `null` when there is none or it is malformed. */
export function unsubscribeTokenFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw === '' || raw.length > 600) return null;
  const token = new URLSearchParams(raw).get('token');
  return token !== null && TOKEN.test(token) ? token : null;
}

const path = (token: string) => `/notifications/unsubscribe?token=${encodeURIComponent(token)}`;

/** `GET /notifications/unsubscribe`: which category the link stops; changes nothing. */
export function checkUnsubscribe(token: string): Promise<EmailUnsubscribeResult> {
  return publicApi.get<EmailUnsubscribeResult>(path(token));
}

/** `POST /notifications/unsubscribe`: turns that category's email off. */
export function confirmUnsubscribe(token: string): Promise<EmailUnsubscribeResult> {
  return publicApi.post<EmailUnsubscribeResult>(path(token));
}
