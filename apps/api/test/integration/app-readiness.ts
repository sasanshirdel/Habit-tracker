import type { INestApplication } from '@nestjs/common';
import type { RedisConnection } from '../../src/queue/redis-connection.service.js';

/** Upper bound for the shared Redis connection to become ready after `app.init()`. */
export const REDIS_READY_TIMEOUT_MS = 10_000;

/**
 * Resolves once the shared Redis connection is `ready`; rejects (failing the hook loudly) if it is
 * not within `timeoutMs`.
 *
 * Why the integration harness needs this: `app.init()` returns before ioredis has finished
 * connecting (startup deliberately does not require Redis — the instance is simply *not ready*
 * until it connects, and production traffic is gated by `/api/v1/health/ready`). Until then the
 * rate-limit store refuses with `not_connected`, and fail-closed policies such as `auth` answer
 * 503 `SERVICE_UNAVAILABLE` — so a test file whose first request is `POST /auth/register` could
 * race the connection and see a 503. Event-driven (no polling, no silent give-up).
 */
export async function waitForRedisReady(
  connection: Pick<RedisConnection, 'isReady' | 'client'>,
  timeoutMs = REDIS_READY_TIMEOUT_MS,
): Promise<void> {
  if (connection.isReady) return;
  const { client } = connection;
  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(`Redis connection not ready within ${timeoutMs} ms (status: ${client.status})`),
      );
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      client.off('ready', onReady);
    };
    client.on('ready', onReady);
    // The connection may have become ready between the first check and the listener.
    if (connection.isReady) onReady();
  });
}

/**
 * Waits until an initialised API instance can serve its first request: its shared Redis
 * connection (rate limiter, queue producers) is ready. Call right after `await app.init()`.
 */
export async function awaitAppReady(app: INestApplication): Promise<void> {
  // Imported lazily, like the app itself, so it is the same module instance the app resolved
  // after the test file set its environment.
  const { RedisConnection: Connection } = await import('../../src/queue/index.js');
  await waitForRedisReady(app.get(Connection));
}
