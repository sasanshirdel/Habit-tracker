import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { waitForRedisReady } from './app-readiness.js';

// Regression for the integration flake where the first request of a test file
// (`POST /auth/register`, rate-limit class `auth`, fails closed) answered 503 because the app's
// Redis connection was still connecting: the harness now waits for `ready` deterministically.
class FakeClient extends EventEmitter {
  status = 'connecting';
  becomeReady(): void {
    this.status = 'ready';
    this.emit('ready');
  }
}

function fakeConnection(client: FakeClient) {
  return {
    client,
    get isReady() {
      return client.status === 'ready';
    },
  } as unknown as Parameters<typeof waitForRedisReady>[0];
}

describe('waitForRedisReady (integration harness)', () => {
  it('returns at once when the connection is already ready', async () => {
    const client = new FakeClient();
    client.status = 'ready';
    await expect(waitForRedisReady(fakeConnection(client), 10)).resolves.toBeUndefined();
    expect(client.listenerCount('ready')).toBe(0);
  });

  it('waits for the ready event instead of answering early, then removes its listener', async () => {
    const client = new FakeClient();
    let settled = false;
    const waiting = waitForRedisReady(fakeConnection(client), 1_000).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    client.becomeReady();
    await waiting;
    expect(settled).toBe(true);
    expect(client.listenerCount('ready')).toBe(0);
  });

  it('fails loudly with the connection status when Redis never becomes ready', async () => {
    const client = new FakeClient();
    client.status = 'reconnecting';
    await expect(waitForRedisReady(fakeConnection(client), 30)).rejects.toThrow(
      'Redis connection not ready within 30 ms (status: reconnecting)',
    );
    expect(client.listenerCount('ready')).toBe(0);
  });
});
