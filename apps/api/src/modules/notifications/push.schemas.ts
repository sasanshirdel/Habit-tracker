import { z } from 'zod';
import { pushSubscriptionSaveSchema, pushUnsubscribeSchema } from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the Web Push routes (backlog P8-05, ADR-0071). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `push.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });

export const pushSubscriptionIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your push subscriptions.' });

export const pushSubscriptionBodySchema = pushSubscriptionSaveSchema.meta({
  description:
    '`PushSubscription.toJSON()` of this browser. The endpoint must be an https URL of a known push service (FCM, Mozilla, Windows, Apple).',
});

export const pushUnsubscribeBodySchema = pushUnsubscribeSchema.meta({
  description: 'The endpoint of the subscription to remove (sent in the body so it stays out of URLs and logs).',
});

export const pushPublicKeySchema = component(
  z.strictObject({
    available: z.boolean().meta({ description: 'False when this server has no VAPID keys.' }),
    publicKey: z
      .string()
      .nullable()
      .meta({ description: 'base64url P-256 key for `applicationServerKey`; null when unavailable.' }),
  }),
  { id: 'PushPublicKey', description: 'Whether Web Push is available, and the VAPID public key.' },
);

export const pushDeviceSchema = component(
  z.strictObject({
    id: z.uuid(),
    client: z.strictObject({
      browser: z.string(),
      os: z.string(),
      device: z.string(),
    }),
    pushService: z.string().meta({ description: 'Host of the push service.' }),
    current: z.boolean().meta({ description: 'Created from the session making this request.' }),
    createdAt: instant('Subscribed (UTC).'),
    lastSuccessAt: instant('Last accepted push (UTC); null if none yet.').nullable(),
    disabled: z
      .boolean()
      .meta({ description: 'Disabled after repeated failures; subscribe again to re-enable.' }),
  }),
  {
    id: 'PushDevice',
    description: 'A browser that receives your push notifications. Never the endpoint or keys.',
  },
);

export const pushDeviceListSchema = component(z.strictObject({ data: z.array(pushDeviceSchema) }), {
  id: 'PushDeviceList',
  description: 'Your devices with push on, newest first.',
});

export const pushSubscriptionNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'PushSubscriptionNotFoundError',
    description: '404 `NOT_FOUND`: not one of your push subscriptions.',
  },
);

