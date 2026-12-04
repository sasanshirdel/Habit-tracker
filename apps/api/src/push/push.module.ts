import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BaseEnv } from '../config/env.js';
import { vapidPrivateKeyObject } from './web-push-crypto.js';
import { PUSH_CONFIG, PUSH_FETCH, WebPushSender, type PushConfig } from './web-push-sender.js';

/** Thrown at start-up when the VAPID keys do not form a pair; names the variables, never values. */
export class PushConfigError extends Error {
  override readonly name = 'PushConfigError';
}

/** Resolves the validated environment into a `PushConfig` (checks the key pair belongs together). */
export function resolvePushConfig(
  env: Partial<
    Pick<
      BaseEnv,
      'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'PUSH_TEST_ENDPOINT_ORIGIN'
    >
  >,
): PushConfig {
  const {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_SUBJECT: subject,
  } = env;
  if (!publicKey || !privateKey || !subject) {
    return {
      available: false,
      publicKey: null,
      subject: null,
      signingKey: null,
      extraOrigin: env.PUSH_TEST_ENDPOINT_ORIGIN,
    };
  }
  let signingKey;
  try {
    signingKey = vapidPrivateKeyObject(publicKey, privateKey.reveal());
  } catch {
    throw new PushConfigError(
      'Invalid environment configuration:\n  - VAPID_PRIVATE_KEY / VAPID_PUBLIC_KEY: not a matching P-256 key pair',
    );
  }
  return {
    available: true,
    publicKey,
    subject,
    signingKey,
    extraOrigin: env.PUSH_TEST_ENDPOINT_ORIGIN,
  };
}

/**
 * Web Push platform area (backlog P8-05, ADR-0071): the resolved VAPID configuration and the
 * `WebPushSender` (RFC 8291 encryption + RFC 8292 VAPID on `node:crypto`, endpoint allow-list).
 * Used by the notifications module (subscriptions in the API, delivery in the worker).
 */
@Module({
  providers: [
    {
      provide: PUSH_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService<BaseEnv, true>): PushConfig =>
        resolvePushConfig({
          VAPID_PUBLIC_KEY: config.get('VAPID_PUBLIC_KEY', { infer: true }),
          VAPID_PRIVATE_KEY: config.get('VAPID_PRIVATE_KEY', { infer: true }),
          VAPID_SUBJECT: config.get('VAPID_SUBJECT', { infer: true }),
          PUSH_TEST_ENDPOINT_ORIGIN: config.get('PUSH_TEST_ENDPOINT_ORIGIN', { infer: true }),
        }),
    },
    { provide: PUSH_FETCH, useValue: (...args: Parameters<typeof fetch>) => fetch(...args) },
    WebPushSender,
  ],
  exports: [PUSH_CONFIG, WebPushSender],
})
export class PushModule {}
