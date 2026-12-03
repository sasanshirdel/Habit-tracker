import { createPublicKey, verify } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { VapidPrivateKey } from '../config/push-env.js';
import { allowedPushEndpoint, pushServiceHost } from './push-endpoint.js';
import { PushConfigError, resolvePushConfig } from './push.module.js';
import { createTestSubscriptionKeys, decryptTestPayload } from './testing.js';
import {
  createVapidJwt,
  encryptPayload,
  fromBase64Url,
  generateVapidKeys,
  isP256PublicKey,
  toBase64Url,
  vapidPrivateKeyObject,
} from './web-push-crypto.js';
import { WebPushSender, classifyPushResponse, type PushFetch } from './web-push-sender.js';

const b = (s: string) => fromBase64Url(s.replace(/\s+/g, ''));

/** RFC 8291 Appendix A / §5. */
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  header:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  ciphertext: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
};

describe('RFC 8291 encryption (P8-05)', () => {
  it('reproduces the Appendix A known-answer vector byte for byte', () => {
    const body = encryptPayload({
      plaintext: Buffer.from(RFC.plaintext),
      uaPublic: b(RFC.uaPublic),
      authSecret: b(RFC.auth),
      salt: b(RFC.salt),
      asPrivate: b(RFC.asPrivate),
    });
    expect(body.subarray(0, 86).equals(b(RFC.header))).toBe(true);
    expect(toBase64Url(body.subarray(86))).toBe(RFC.ciphertext);
    expect(body.length).toBe(86 + 42 + 16);
  });

  it('round-trips with random keys, salt and padding and decrypts with the subscription key', () => {
    const keys = createTestSubscriptionKeys();
    const plaintext = Buffer.from(JSON.stringify({ title: 'سلام', body: 'hi' }));
    const body = encryptPayload({
      plaintext,
      uaPublic: fromBase64Url(keys.p256dh),
      authSecret: fromBase64Url(keys.auth),
      padding: 7,
    });
    expect(decryptTestPayload(body, keys).equals(plaintext)).toBe(true);
    const other = encryptPayload({
      plaintext,
      uaPublic: fromBase64Url(keys.p256dh),
      authSecret: fromBase64Url(keys.auth),
    });
    expect(other.subarray(0, 16).equals(body.subarray(0, 16))).toBe(false); // fresh salt
  });

  it('refuses keys that are not P-256 points, a wrong auth length and oversize payloads', () => {
    const keys = createTestSubscriptionKeys();
    const ua = fromBase64Url(keys.p256dh);
    const notOnCurve = Buffer.from(ua);
    notOnCurve[64] = notOnCurve[64]! ^ 1;
    expect(isP256PublicKey(ua)).toBe(true);
    expect(isP256PublicKey(notOnCurve)).toBe(false);
    expect(isP256PublicKey(ua.subarray(1))).toBe(false);
    const auth = fromBase64Url(keys.auth);
    const plaintext = Buffer.from('x');
    expect(() => encryptPayload({ plaintext, uaPublic: notOnCurve, authSecret: auth })).toThrow(
      'Invalid p256dh key',
    );
    expect(() =>
      encryptPayload({ plaintext, uaPublic: ua, authSecret: auth.subarray(0, 8) }),
    ).toThrow('Invalid auth secret');
    expect(() =>
      encryptPayload({ plaintext: Buffer.alloc(4000), uaPublic: ua, authSecret: auth }),
    ).toThrow(RangeError);
  });

  it('accepts only strict base64url', () => {
    expect(() => fromBase64Url('a+b/')).toThrow();
    expect(() => fromBase64Url('abc=')).toThrow();
    expect(fromBase64Url('AQID').equals(Buffer.from([1, 2, 3]))).toBe(true);
  });
});

describe('VAPID (RFC 8292, P8-05)', () => {
  it('generates key pairs in the browser format and signs an ES256 JWT that verifies', () => {
    const keys = generateVapidKeys();
    expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const key = vapidPrivateKeyObject(keys.publicKey, keys.privateKey);
    const jwt = createVapidJwt(
      { audience: 'https://fcm.googleapis.com', subject: 'mailto:ops@example.com', expiresAt: 1e9 },
      key,
    );
    const [h, p, s] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(fromBase64Url(h).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(fromBase64Url(p).toString())).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: 1e9,
      sub: 'mailto:ops@example.com',
    });
    const signature = fromBase64Url(s);
    expect(signature.length).toBe(64); // raw r ‖ s, not DER
    const point = fromBase64Url(keys.publicKey);
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: toBase64Url(point.subarray(1, 33)),
        y: toBase64Url(point.subarray(33)),
      },
      format: 'jwk',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      ),
    ).toBe(true);
  });

  it('refuses a private key that does not belong to the public key, naming no value', () => {
    const a = generateVapidKeys();
    const c = generateVapidKeys();
    expect(() => vapidPrivateKeyObject(a.publicKey, c.privateKey)).toThrow(/does not match/);
    let message = '';
    try {
      resolvePushConfig({
        VAPID_PUBLIC_KEY: a.publicKey,
        VAPID_PRIVATE_KEY: new VapidPrivateKey(c.privateKey),
        VAPID_SUBJECT: 'mailto:ops@example.com',
        PUSH_TEST_ENDPOINT_ORIGIN: undefined,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(PushConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain('VAPID_PRIVATE_KEY');
    expect(message).not.toContain(c.privateKey);
    expect(message).not.toContain(a.publicKey);
  });

  it('is unavailable without keys, and the wrapped private key never prints', () => {
    expect(resolvePushConfig({}).available).toBe(false);
    const secret = new VapidPrivateKey('secret-value');
    expect(`${secret}`).toBe('[redacted]');
    expect(JSON.stringify({ secret })).not.toContain('secret-value');
    expect(inspect(secret)).not.toContain('secret-value');
  });
});

describe('push endpoint allow-list (SSRF, P8-05)', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/QGxF',
    'https://api.push.apple.com/3/device/abc',
  ])('allows %s', (url) => {
    expect(allowedPushEndpoint(url)).not.toBeNull();
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/x',
    'https://evil.example/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.example/x',
    'https://push.services.mozilla.com/x',
    'https://evilpush.services.mozilla.com/x',
    'https://user:pw@fcm.googleapis.com/x',
    'https://169.254.169.254/latest',
    'https://localhost/x',
    'http://127.0.0.1:4555/push',
    'not a url',
    `https://fcm.googleapis.com/${'a'.repeat(1100)}`,
  ])('refuses %s', (url) => {
    expect(allowedPushEndpoint(url)).toBeNull();
  });

  it('allows the test-only extra origin (http included) and nothing else on that host', () => {
    const policy = { extraOrigin: 'http://127.0.0.1:4555' };
    expect(allowedPushEndpoint('http://127.0.0.1:4555/push/1', policy)).not.toBeNull();
    expect(allowedPushEndpoint('http://127.0.0.1:4556/push/1', policy)).toBeNull();
    expect(pushServiceHost('https://fcm.googleapis.com/fcm/send/abc')).toBe('fcm.googleapis.com');
  });
});

describe('WebPushSender (P8-05)', () => {
  const keys = generateVapidKeys();
  const config = resolvePushConfig({
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: new VapidPrivateKey(keys.privateKey),
    VAPID_SUBJECT: 'mailto:ops@example.com',
    PUSH_TEST_ENDPOINT_ORIGIN: undefined,
  });
  const sub = createTestSubscriptionKeys();
  const target = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...sub };

  it.each([
    [201, 'delivered'],
    [404, 'gone'],
    [410, 'gone'],
    [413, 'too_large'],
    [429, 'retry'],
    [503, 'retry'],
    [400, 'rejected'],
    [403, 'rejected'],
    [301, 'rejected'],
  ] as const)('classifies %i as %s', (status, outcome) => {
    expect(classifyPushResponse(status)).toBe(outcome);
  });

  it('POSTs an encrypted body with VAPID, TTL, Urgency and no redirects', async () => {
    const fetchImpl = vi.fn<PushFetch>(async () => new Response(null, { status: 201 }));
    const sender = new WebPushSender(config, fetchImpl);
    const result = await sender.send(target, Buffer.from('{"t":1}'), {
      ttlSeconds: 3600,
      urgency: 'normal',
      topic: 'n1',
    });
    expect(result).toEqual({ outcome: 'delivered', status: 201 });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(target.endpoint);
    expect(init?.redirect).toBe('manual');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers.TTL).toBe('3600');
    expect(headers.Urgency).toBe('normal');
    expect(headers.Topic).toBe('n1');
    expect(headers.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    expect(
      decryptTestPayload(init?.body as Buffer, sub).toString(),
    ).toBe('{"t":1}');
  });

  it('re-checks the allow-list at send time and treats network errors as retryable', async () => {
    const fetchImpl = vi.fn<PushFetch>(async () => {
      throw new TypeError('fetch failed');
    });
    const sender = new WebPushSender(config, fetchImpl);
    expect(
      await sender.send({ ...target, endpoint: 'https://evil.example/x' }, Buffer.from('x'), {
        ttlSeconds: 60,
        urgency: 'low',
      }),
    ).toEqual({ outcome: 'blocked', status: null });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await sender.send(target, Buffer.from('x'), { ttlSeconds: 60, urgency: 'low' })).toEqual(
      { outcome: 'retry', status: null },
    );
  });
});
