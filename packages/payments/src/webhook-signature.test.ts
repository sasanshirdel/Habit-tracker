import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakePaymentAdapter, FAKE_SIGNATURE_HEADER } from './adapters/fake.js';
import { resolvePaymentsConfig } from './config.js';
import { createPaymentGateway } from './gateway.js';
import { NonePaymentAdapter } from './adapters/none.js';
import { isPaymentError } from './errors.js';
import { money } from './money.js';
import { redactPaymentPayload, REDACTED } from './redact.js';
import {
  computeWebhookSignature,
  parseSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from './webhook-signature.js';

const SECRET = 'whsec_test_0123456789abcdef0123456789abcdef';
const OTHER = 'whsec_other_0123456789abcdef0123456789abcdef';
const NOW_S = 1_800_000_000;
const now = () => NOW_S * 1000;
const BODY = '{"id":"evt_1","type":"payment.succeeded"}';

describe('webhook signatures (Stripe-Signature scheme, P9-07)', () => {
  it('matches the Stripe construction: hex HMAC-SHA256 of "t.payload"', () => {
    const expected = createHmac('sha256', SECRET).update(`${NOW_S}.${BODY}`).digest('hex');
    expect(computeWebhookSignature({ secret: SECRET, payload: BODY, timestamp: NOW_S })).toBe(
      expected,
    );
    expect(signWebhookPayload({ secret: SECRET, payload: BODY, timestamp: NOW_S })).toBe(
      `t=${NOW_S},v1=${expected}`,
    );
  });

  it('accepts a valid signature', () => {
    const header = signWebhookPayload({ secret: SECRET, payload: BODY, timestamp: NOW_S - 10 });
    expect(verifyWebhookSignature({ secrets: [SECRET], payload: BODY, header, now })).toEqual({
      ok: true,
      timestamp: NOW_S - 10,
    });
  });

  it('accepts any of several v1 values and any of several secrets (rotation); ignores v0', () => {
    const good = computeWebhookSignature({ secret: SECRET, payload: BODY, timestamp: NOW_S });
    const header = `t=${NOW_S},v0=${'a'.repeat(64)},v1=${'0'.repeat(64)},v1=${good}`;
    expect(verifyWebhookSignature({ secrets: [SECRET], payload: BODY, header, now }).ok).toBe(true);
    const signedOld = signWebhookPayload({ secret: OTHER, payload: BODY, timestamp: NOW_S });
    expect(
      verifyWebhookSignature({ secrets: [SECRET, OTHER], payload: BODY, header: signedOld, now })
        .ok,
    ).toBe(true);
  });

  it('rejects a tampered body, a wrong secret, a missing or malformed header', () => {
    const header = signWebhookPayload({ secret: SECRET, payload: BODY, timestamp: NOW_S });
    const reason = (input: { payload?: string; header?: string; secrets?: string[] }) => {
      const r = verifyWebhookSignature({
        secrets: input.secrets ?? [SECRET],
        payload: input.payload ?? BODY,
        header: 'header' in input ? input.header : header,
        now,
      });
      return r.ok ? 'ok' : r.reason;
    };
    expect(reason({ payload: `${BODY} ` })).toBe('signature_mismatch');
    expect(reason({ payload: BODY.replace('evt_1', 'evt_2') })).toBe('signature_mismatch');
    expect(reason({ secrets: [OTHER] })).toBe('signature_mismatch');
    expect(reason({ secrets: [] })).toBe('signature_mismatch');
    expect(reason({ header: undefined })).toBe('missing_header');
    expect(reason({ header: '' })).toBe('missing_header');
    expect(reason({ header: 'garbage' })).toBe('malformed_header');
    expect(reason({ header: `v1=${'0'.repeat(64)}` })).toBe('malformed_header');
    expect(reason({ header: `t=abc,v1=${'0'.repeat(64)}` })).toBe('malformed_header');
    expect(reason({ header: `t=${NOW_S}` })).toBe('no_signature');
    expect(reason({ header: `t=${NOW_S},v1=short` })).toBe('no_signature');
    expect(reason({ header: `t=${NOW_S},v1=${'0'.repeat(2000)}` })).toBe('malformed_header');
  });

  it('rejects timestamps outside the window (default 300 s), past or future: replay', () => {
    const at = (t: number, toleranceSeconds?: number) => {
      const header = signWebhookPayload({ secret: SECRET, payload: BODY, timestamp: t });
      const r = verifyWebhookSignature({
        secrets: [SECRET],
        payload: BODY,
        header,
        now,
        ...(toleranceSeconds === undefined ? {} : { toleranceSeconds }),
      });
      return r.ok ? 'ok' : r.reason;
    };
    expect(at(NOW_S - 300)).toBe('ok');
    expect(at(NOW_S - 301)).toBe('timestamp_out_of_tolerance');
    expect(at(NOW_S + 301)).toBe('timestamp_out_of_tolerance');
    expect(at(NOW_S - 3600, 7200)).toBe('ok');
  });

  it('parses headers with spaces and repeated v1', () => {
    expect(parseSignatureHeader(`t=5, v1=AB, v1=cd`)).toEqual({
      timestamp: 5,
      signatures: ['ab', 'cd'],
    });
    expect(parseSignatureHeader('t=1,t=2,v1=aa')).toBeNull();
  });
});

describe('fake adapter webhooks use the same scheme', () => {
  it('signs `fake-signature` like Stripe and verifies before parsing', async () => {
    const clock = new Date(NOW_S * 1000);
    const fake = new FakePaymentAdapter({ webhookSecrets: [SECRET], now: () => clock });
    const gateway = createPaymentGateway(fake);
    const session = await gateway.createCheckout({
      idempotencyKey: 'checkout-key-1',
      amount: money(500, 'USD'),
      purpose: 'initial',
      reference: 'ref-1',
      returnUrl: 'https://app.example.invalid/return',
    });
    const req = fake.webhook(session.providerRef, 'payment.succeeded');
    expect(req.headers[FAKE_SIGNATURE_HEADER]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(gateway.verifyWebhook(req)).toEqual({ ok: true, timestamp: NOW_S });
    expect((await gateway.parseWebhook(req)).kind).toBe('payment.succeeded');

    const reasonOf = (r: ReturnType<typeof gateway.verifyWebhook>) => (r.ok ? 'ok' : r.reason);
    expect(
      reasonOf(
        gateway.verifyWebhook(
          fake.webhook(session.providerRef, 'payment.succeeded', { secret: OTHER }),
        ),
      ),
    ).toBe('signature_mismatch');
    expect(
      reasonOf(
        gateway.verifyWebhook(
          fake.webhook(session.providerRef, 'payment.succeeded', { timestamp: NOW_S - 600 }),
        ),
      ),
    ).toBe('timestamp_out_of_tolerance');
    const expired = fake.webhook(session.providerRef, 'payment.succeeded', {
      timestamp: NOW_S - 600,
    });
    await expect(gateway.parseWebhook(expired)).rejects.toSatisfy(
      (e: unknown) => isPaymentError(e) && e.code === 'WEBHOOK_SIGNATURE_INVALID',
    );
  });

  it('none (and webhook-less adapters) answer unsupported and never throw', () => {
    const none = createPaymentGateway(new NonePaymentAdapter());
    expect(none.verifyWebhook({ rawBody: '{}', headers: {} })).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('config requires a ≥ 32-char PAYMENTS_FAKE_WEBHOOK_SECRET with fake, and hides it', () => {
    expect(() => resolvePaymentsConfig({ NODE_ENV: 'test', PAYMENTS_PROVIDER: 'fake' })).toThrow(
      /PAYMENTS_FAKE_WEBHOOK_SECRET/,
    );
    expect(() =>
      resolvePaymentsConfig({
        NODE_ENV: 'test',
        PAYMENTS_PROVIDER: 'fake',
        PAYMENTS_FAKE_WEBHOOK_SECRET: 'short',
      }),
    ).toThrow(/at least 32/);
    const config = resolvePaymentsConfig({
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'fake',
      PAYMENTS_FAKE_WEBHOOK_SECRET: SECRET,
    });
    expect(config.fakeWebhookSecret).toBe(SECRET);
    expect(config.anyEnabled).toBe(true);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    // none: the secret is neither needed nor kept.
    const off = resolvePaymentsConfig({
      NODE_ENV: 'production',
      PAYMENTS_FAKE_WEBHOOK_SECRET: SECRET,
    });
    expect(off.anyEnabled).toBe(false);
    expect(off.fakeWebhookSecret).toBeUndefined();
  });

  it('redaction masks signature headers and secrets in anything that must be inspected', () => {
    const out = redactPaymentPayload({
      headers: { 'stripe-signature': 't=1,v1=abc', authorization: 'Bearer x' },
      secret: SECRET,
      card: '4242 4242 4242 4242',
      note: 'paid with 4242424242424242',
    }) as Record<string, Record<string, unknown> | unknown>;
    expect(out).toEqual({
      headers: { 'stripe-signature': REDACTED, authorization: REDACTED },
      secret: REDACTED,
      card: REDACTED,
      note: 'paid with [pan:****4242]',
    });
  });
});
