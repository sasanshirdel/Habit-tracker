import { Inject, Injectable, Logger } from '@nestjs/common';
import type { KeyObject } from 'node:crypto';
import { allowedPushEndpoint } from './push-endpoint.js';
import {
  createVapidJwt,
  encryptPayload,
  fromBase64Url,
  vapidAuthorization,
} from './web-push-crypto.js';

/** Resolved Web Push configuration (`PushModule`); `available` is false without VAPID keys. */
export interface PushConfig {
  readonly available: boolean;
  /** base64url public key for `PushManager.subscribe`, or null when unavailable. */
  readonly publicKey: string | null;
  readonly subject: string | null;
  /** The signing key; never logged (a `KeyObject` prints no key material). */
  readonly signingKey: KeyObject | null;
  /** `PUSH_TEST_ENDPOINT_ORIGIN` (NODE_ENV=test only). */
  readonly extraOrigin: string | undefined;
}

export const PUSH_CONFIG = Symbol('PUSH_CONFIG');

/** What `fetch` the sender uses (tests inject a fake). */
export const PUSH_FETCH = Symbol('PUSH_FETCH');
export type PushFetch = typeof fetch;

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushSendOptions {
  /** Seconds the push service keeps an undelivered message (RFC 8030 `TTL`). */
  ttlSeconds: number;
  urgency: 'very-low' | 'low' | 'normal' | 'high';
  /** RFC 8030 `Topic` (≤ 32 base64url characters): a newer message replaces an undelivered one. */
  topic?: string;
}

/**
 * - `delivered`: the push service accepted it (2xx).
 * - `gone`: 404 / 410 — the subscription no longer exists; delete it.
 * - `retry`: 429, 5xx, a timeout or a network error — try again later.
 * - `too_large`: 413 — the payload is too big; retrying cannot help.
 * - `rejected`: any other answer (400, 401, 403, a redirect).
 * - `blocked`: the endpoint is not on the allow-list (anymore); nothing was sent.
 */
export type PushSendOutcome = 'delivered' | 'gone' | 'retry' | 'too_large' | 'rejected' | 'blocked';

export interface PushSendResult {
  outcome: PushSendOutcome;
  /** HTTP status when the push service answered. */
  status: number | null;
}

/** JWTs are valid 12 h and reused per push-service origin until 1 h before they expire. */
const JWT_LIFETIME_S = 12 * 3600;
const JWT_REFRESH_S = 3600;
const SEND_TIMEOUT_MS = 10_000;

export function classifyPushResponse(status: number): PushSendOutcome {
  if (status >= 200 && status < 300) return 'delivered';
  if (status === 404 || status === 410) return 'gone';
  if (status === 413) return 'too_large';
  if (status === 429 || status >= 500) return 'retry';
  return 'rejected';
}

/**
 * Sends one encrypted Web Push message (backlog P8-05, ADR-0071): re-checks the endpoint against
 * the allow-list, encrypts the payload for the subscription (RFC 8291), signs a VAPID JWT for the
 * push service's origin (RFC 8292) and POSTs with `TTL`, `Urgency` and `Content-Encoding:
 * aes128gcm`, never following redirects. Logs the push-service host and status only — never the
 * endpoint, the keys or the payload.
 */
@Injectable()
export class WebPushSender {
  private readonly logger = new Logger('WebPush');
  private readonly jwts = new Map<string, { jwt: string; exp: number }>();

  constructor(
    @Inject(PUSH_CONFIG) private readonly config: PushConfig,
    @Inject(PUSH_FETCH) private readonly fetchImpl: PushFetch,
  ) {}

  get available(): boolean {
    return this.config.available;
  }

  private authorization(audience: string, nowS: number): string {
    const { signingKey, subject, publicKey } = this.config;
    if (!signingKey || !subject || !publicKey) throw new Error('Web Push is not configured');
    const cached = this.jwts.get(audience);
    if (cached && cached.exp - nowS > JWT_REFRESH_S)
      return vapidAuthorization(cached.jwt, publicKey);
    const exp = nowS + JWT_LIFETIME_S;
    const jwt = createVapidJwt({ audience, subject, expiresAt: exp }, signingKey);
    this.jwts.set(audience, { jwt, exp });
    return vapidAuthorization(jwt, publicKey);
  }

  async send(
    target: PushTarget,
    payload: Uint8Array,
    options: PushSendOptions,
    now = new Date(),
  ): Promise<PushSendResult> {
    const url = allowedPushEndpoint(target.endpoint, { extraOrigin: this.config.extraOrigin });
    if (!url) return { outcome: 'blocked', status: null };
    const body = encryptPayload({
      plaintext: payload,
      uaPublic: fromBase64Url(target.p256dh),
      authSecret: fromBase64Url(target.auth),
    });
    const headers: Record<string, string> = {
      Authorization: this.authorization(url.origin, Math.floor(now.getTime() / 1000)),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(options.ttlSeconds),
      Urgency: options.urgency,
    };
    if (options.topic) headers.Topic = options.topic;
    let status: number;
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      status = response.status;
      // Drain the body so the connection is released; its content is never read or logged.
      await response.arrayBuffer().catch(() => undefined);
    } catch {
      this.logger.warn({ msg: 'push send failed', host: url.hostname, status: null });
      return { outcome: 'retry', status: null };
    }
    const outcome = classifyPushResponse(status);
    if (outcome !== 'delivered') {
      this.logger.warn({ msg: 'push send not accepted', host: url.hostname, status, outcome });
    }
    return { outcome, status };
  }
}
