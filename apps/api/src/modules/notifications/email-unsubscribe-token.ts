import { createHmac, timingSafeEqual } from 'node:crypto';
import { NOTIFICATION_CATEGORIES, type NotificationCategory } from '@habit/shared-types';
import { z } from 'zod';

/**
 * Signed one-click unsubscribe tokens for notification emails (backlog P8-06, ADR-0072).
 *
 * `<payload>.<signature>`, both base64url: the payload is `{v:1, u:userId, c:category,
 * ch:"email", e:expiry (unix seconds)}` and the signature HMAC-SHA256 over a domain-separation
 * prefix plus the payload, keyed with `EMAIL_NOTIFICATIONS_SECRET`. A token only ever turns **one
 * category's email channel off for one user**; it is not a login. Stateless: it expires after
 * {@link UNSUBSCRIBE_TOKEN_TTL_DAYS} days and all outstanding tokens die when the secret rotates.
 * Verification is constant-time and refuses anything malformed, tampered, expired, for another
 * channel or an unknown category.
 */

export const UNSUBSCRIBE_TOKEN_TTL_DAYS = 60;
/** Longest token accepted (a real one is ~150 characters). */
export const UNSUBSCRIBE_TOKEN_MAX_LENGTH = 512;
export const UNSUBSCRIBE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{43}$/;

const DOMAIN = 'habit.notifications.email-unsubscribe.v1:';
const DAY_S = 86_400;

const payloadSchema = z.strictObject({
  v: z.literal(1),
  u: z.uuid(),
  c: z.enum(NOTIFICATION_CATEGORIES),
  ch: z.literal('email'),
  e: z.number().int().positive(),
});

export interface UnsubscribeClaim {
  userId: string;
  category: NotificationCategory;
}

const sign = (secret: string, payload: string) =>
  createHmac('sha256', secret).update(DOMAIN).update(payload).digest('base64url');

export function signUnsubscribeToken(
  secret: string,
  claim: UnsubscribeClaim,
  now = new Date(),
  ttlDays = UNSUBSCRIBE_TOKEN_TTL_DAYS,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      u: claim.userId,
      c: claim.category,
      ch: 'email',
      e: Math.floor(now.getTime() / 1000) + ttlDays * DAY_S,
    }),
  ).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

/** The claim of a valid, unexpired token signed with `secret`, else `null`. */
export function verifyUnsubscribeToken(
  secret: string,
  token: unknown,
  now = new Date(),
): UnsubscribeClaim | null {
  if (typeof token !== 'string' || token.length > UNSUBSCRIBE_TOKEN_MAX_LENGTH) return null;
  if (!UNSUBSCRIBE_TOKEN_PATTERN.test(token)) return null;
  const [payload, signature] = token.split('.') as [string, string];
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const claim = payloadSchema.safeParse(parsed);
  if (!claim.success) return null;
  if (claim.data.e * 1000 <= now.getTime()) return null;
  return { userId: claim.data.u, category: claim.data.c };
}
