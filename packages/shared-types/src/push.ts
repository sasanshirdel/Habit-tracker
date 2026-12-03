import type { ClientDescription } from './account.js';

/**
 * Web Push (backlog P8-05, ADR-0071): the browser subscriptions of the signed-in user and the
 * payload the service worker receives. A subscription belongs to the session that created it.
 */

export const PUSH_LIMITS = {
  /** Longest endpoint URL accepted. */
  endpointMaxLength: 1024,
  /** Subscriptions kept per user; subscribing beyond it drops the oldest. */
  subscriptionsPerUser: 20,
  /** Consecutive failed sends after which a subscription is disabled until it subscribes again. */
  maxFailures: 5,
  /** The JSON payload is kept below this many bytes (push services accept ~4 KB encrypted). */
  payloadMaxBytes: 3000,
  /** How long a push service keeps an undelivered message (seconds). */
  ttlSeconds: 86_400,
} as const;

/** `GET /push/public-key`: the VAPID key for `PushManager.subscribe`, or unavailable. */
export interface PushPublicKey {
  available: boolean;
  /** base64url P-256 public key; null when push is not configured on this server. */
  publicKey: string | null;
}

/** One device (browser subscription) as its owner sees it. Never the endpoint or the keys. */
export interface PushDevice {
  id: string;
  client: ClientDescription;
  /** Host of the push service (`fcm.googleapis.com`). */
  pushService: string;
  /** Created from the session making this request. */
  current: boolean;
  createdAt: string;
  lastSuccessAt: string | null;
  /** Disabled after repeated failures; subscribing again re-enables it. */
  disabled: boolean;
}

export interface PushDeviceList {
  data: PushDevice[];
}

/** What the service worker receives (JSON, encrypted in transit). Rendered in the user's language. */
export interface PushPayload {
  /** Payload format version. */
  v: 1;
  /** Notification id (also the notification tag, so a repeat replaces instead of stacking). */
  id: string;
  title: string;
  body: string | null;
  /** Same-origin path including the locale (`/fa/reviews`). */
  url: string;
  lang: 'en' | 'fa';
  dir: 'ltr' | 'rtl';
}
