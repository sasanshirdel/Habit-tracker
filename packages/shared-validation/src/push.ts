import { z } from 'zod';

/**
 * Input rules of Web Push subscriptions (backlog P8-05, ADR-0071), shared by the API and the web
 * client. The body is what `PushSubscription.toJSON()` returns. The API additionally checks the
 * endpoint against its push-service allow-list (https only, known hosts) — not repeated here.
 */
export const PUSH_VALIDATION_LIMITS = { endpointMaxLength: 1024 } as const;

const endpoint = z.url({ protocol: /^https?$/ }).max(PUSH_VALIDATION_LIMITS.endpointMaxLength);

export const pushSubscriptionSaveSchema = z.strictObject({
  endpoint,
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({
    // base64url P-256 public point (65 bytes) and 16-byte auth secret, without padding.
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/, { message: 'Must be a base64url P-256 key' }),
    auth: z
      .string()
      .regex(/^[A-Za-z0-9_-]{22}$/, { message: 'Must be a base64url 16-byte secret' }),
  }),
});
export type PushSubscriptionSaveRequest = z.output<typeof pushSubscriptionSaveSchema>;

/** `POST /push/subscriptions/unsubscribe`: remove by endpoint (kept out of URLs and logs). */
export const pushUnsubscribeSchema = z.strictObject({ endpoint });
export type PushUnsubscribeRequest = z.output<typeof pushUnsubscribeSchema>;
