import assert from 'node:assert/strict';
import { supports } from './capabilities.js';
import { isPaymentError, type PaymentErrorCode } from './errors.js';
import { money, type PaymentCurrency } from './money.js';
import type { PaymentGateway, PaymentWebhookKind, WebhookRequest } from './types.js';

/**
 * The adapter conformance kit (ADR-0077 §11): a reusable, framework-agnostic contract suite that
 * **every** adapter must pass before it may be registered — today the fake, later the Iranian
 * gateway (P9-05, #81, against its sandbox) and the international provider (P9-06, #82).
 *
 * Each case is `{ name, run }`; `run` throws (node:assert) on failure. Wire it into a test runner:
 *
 * ```ts
 * for (const c of paymentAdapterConformance(harness)) it(c.name, c.run);
 * ```
 *
 * Cases skip themselves (resolve without asserting) for capabilities the adapter does not declare,
 * and instead assert that the gateway refuses those calls with `CAPABILITY_NOT_SUPPORTED`.
 *
 * Status lookups pass `expectedAmount` (P9-05 amendment): Zarinpal can only confirm a payment by
 * re-sending its amount, so the kit calls `getPaymentStatus` the way the reconciliation does.
 */
export type ScriptableOutcome = 'succeed' | 'decline' | 'pending' | 'cancel';

export interface ConformanceDriver {
  /** Arrange the payer's outcome for the next checkout with `reference` (sandbox test card…). */
  scriptOutcome(reference: string, outcome: ScriptableOutcome): void | Promise<void>;
  /** Complete a pending payment later. */
  settle(providerRef: string, outcome: 'succeed' | 'decline' | 'cancel'): void | Promise<void>;
  /** A signed webhook for `providerRef` (only for adapters with `webhooks`). */
  webhook?(
    providerRef: string,
    kind: PaymentWebhookKind,
    opts?: { tamper?: boolean },
  ): WebhookRequest | Promise<WebhookRequest>;
}

export interface ConformanceHarness {
  /** A fresh gateway (wrapping the adapter under test) and its driver, per case. */
  create(): { gateway: PaymentGateway; driver: ConformanceDriver };
  /** Currency to charge in (must be one the adapter declares). */
  currency?: PaymentCurrency;
  /** Amount in minor units (default 1_990_000 IRR-like / 499 USD-like). */
  amountMinor?: number;
}

export interface ConformanceCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

async function rejectsWith(promise: Promise<unknown>, code: PaymentErrorCode): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isPaymentError(error), `expected PaymentError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected ${code}, but the call succeeded`);
}

export function paymentAdapterConformance(harness: ConformanceHarness): ConformanceCase[] {
  const currency = harness.currency ?? 'IRR';
  const amount = money(harness.amountMinor ?? (currency === 'IRR' ? 1_990_000 : 499), currency);
  let seq = 0;
  const key = (label: string) => `conf-${label}-${String((seq += 1)).padStart(4, '0')}`;
  const checkout = (gateway: PaymentGateway, reference: string) =>
    gateway.createCheckout({
      idempotencyKey: key('checkout'),
      amount,
      purpose: 'initial',
      reference,
      returnUrl: 'https://app.example.invalid/billing/return',
    });
  const verify = (gateway: PaymentGateway, providerRef: string, extra = {}) =>
    gateway.verifyReturn({
      idempotencyKey: key('verify'),
      providerRef,
      expectedAmount: amount,
      ...extra,
    });

  const cases: ConformanceCase[] = [
    {
      name: 'declares a well-formed capability profile that includes its charge currency',
      run: async () => {
        const { gateway } = harness.create();
        assert.ok(gateway.enabled);
        assert.ok(gateway.capabilities.features.length > 0);
        assert.ok(supports(gateway.capabilities, { currency }));
        assert.ok(
          supports(gateway.capabilities, 'redirect_verify') ||
            supports(gateway.capabilities, 'webhooks'),
        );
        await Promise.resolve();
      },
    },
    {
      name: 'checkout returns a pending session with a redirect and the exact integer amount',
      run: async () => {
        const { gateway } = harness.create();
        const session = await checkout(gateway, 'ref-session');
        assert.equal(session.status, 'pending');
        assert.equal(session.provider, gateway.id);
        assert.ok(session.providerRef.length > 0);
        assert.match(session.redirectUrl, /^https:\/\//);
        assert.deepEqual({ ...session.amount }, { ...amount });
      },
    },
    {
      name: 'replaying an idempotency key returns the first result; reusing it differently fails',
      run: async () => {
        const { gateway } = harness.create();
        const input = {
          idempotencyKey: key('idem'),
          amount,
          purpose: 'initial' as const,
          reference: 'ref-idem',
          returnUrl: 'https://app.example.invalid/billing/return',
        };
        const first = await gateway.createCheckout(input);
        const again = await gateway.createCheckout(input);
        assert.equal(again.providerRef, first.providerRef);
        await rejectsWith(
          gateway.createCheckout({ ...input, reference: 'ref-other' }),
          'IDEMPOTENCY_KEY_REUSED',
        );
      },
    },
    {
      name: 'rejects malformed money and missing idempotency keys before reaching the provider',
      run: async () => {
        const { gateway } = harness.create();
        const base = {
          idempotencyKey: key('bad'),
          purpose: 'initial' as const,
          reference: 'ref-bad',
          returnUrl: 'https://app.example.invalid/billing/return',
        };
        await rejectsWith(
          gateway.createCheckout({ ...base, amount: { amountMinor: 1.5, currency } }),
          'PAYMENT_INVALID_REQUEST',
        );
        await rejectsWith(
          gateway.createCheckout({ ...base, amount: { amountMinor: 0, currency } }),
          'PAYMENT_INVALID_REQUEST',
        );
        await rejectsWith(
          gateway.createCheckout({ ...base, amount, idempotencyKey: '' }),
          'PAYMENT_INVALID_REQUEST',
        );
      },
    },
    {
      name: 'a successful payment is confirmed only by the server-side verify',
      run: async () => {
        const { gateway, driver } = harness.create();
        if (!supports(gateway.capabilities, 'redirect_verify')) return;
        await driver.scriptOutcome('ref-ok', 'succeed');
        const session = await checkout(gateway, 'ref-ok');
        const result = await verify(gateway, session.providerRef);
        assert.equal(result.status, 'succeeded');
        assert.equal(result.failureCode, null);
        assert.equal(
          (
            await gateway.getPaymentStatus({
              providerRef: session.providerRef,
              expectedAmount: amount,
            })
          ).status,
          'succeeded',
        );
      },
    },
    {
      name: 'never trusts client redirect parameters (a forged "paid" return stays declined)',
      run: async () => {
        const { gateway, driver } = harness.create();
        if (!supports(gateway.capabilities, 'redirect_verify')) return;
        await driver.scriptOutcome('ref-forged', 'decline');
        const session = await checkout(gateway, 'ref-forged');
        const result = await verify(gateway, session.providerRef, {
          returnParams: { status: 'succeeded', Status: 'OK', paid: 'true' },
        });
        assert.equal(result.status, 'declined');
        assert.ok(result.failureCode);
      },
    },
    {
      name: 'refuses to verify against a different expected amount',
      run: async () => {
        const { gateway } = harness.create();
        if (!supports(gateway.capabilities, 'redirect_verify')) return;
        const session = await checkout(gateway, 'ref-amount');
        await rejectsWith(
          gateway.verifyReturn({
            idempotencyKey: key('verify'),
            providerRef: session.providerRef,
            expectedAmount: money(amount.amountMinor - 1, currency),
          }),
          'PAYMENT_INVALID_REQUEST',
        );
      },
    },
    {
      name: 'a pending payment stays pending until the provider settles it',
      run: async () => {
        const { gateway, driver } = harness.create();
        if (!supports(gateway.capabilities, 'redirect_verify')) return;
        await driver.scriptOutcome('ref-pending', 'pending');
        const session = await checkout(gateway, 'ref-pending');
        assert.equal((await verify(gateway, session.providerRef)).status, 'pending');
        await driver.settle(session.providerRef, 'succeed');
        assert.equal(
          (
            await gateway.getPaymentStatus({
              providerRef: session.providerRef,
              expectedAmount: amount,
            })
          ).status,
          'succeeded',
        );
      },
    },
    {
      name: 'unknown references are PAYMENT_NOT_FOUND',
      run: async () => {
        const { gateway } = harness.create();
        await rejectsWith(
          gateway.getPaymentStatus({ providerRef: 'does-not-exist', expectedAmount: amount }),
          'PAYMENT_NOT_FOUND',
        );
      },
    },
    {
      name: 'refunds follow the declared refund capability',
      run: async () => {
        const { gateway, driver } = harness.create();
        await driver.scriptOutcome('ref-refund', 'succeed');
        const session = await checkout(gateway, 'ref-refund');
        if (supports(gateway.capabilities, 'redirect_verify')) {
          await verify(gateway, session.providerRef);
        }
        const partial = money(Math.floor(amount.amountMinor / 4), currency);
        if (!supports(gateway.capabilities, 'refund_partial')) {
          await rejectsWith(
            gateway.refund({
              idempotencyKey: key('refund'),
              providerRef: session.providerRef,
              amount: partial,
            }),
            'CAPABILITY_NOT_SUPPORTED',
          );
        } else {
          const r = await gateway.refund({
            idempotencyKey: key('refund'),
            providerRef: session.providerRef,
            amount: partial,
          });
          assert.equal(r.payment.status, 'partially_refunded');
          await rejectsWith(
            gateway.refund({
              idempotencyKey: key('refund'),
              providerRef: session.providerRef,
              amount,
            }),
            'REFUND_EXCEEDS_CAPTURED',
          );
        }
        if (!supports(gateway.capabilities, 'refund_full')) {
          await rejectsWith(
            gateway.refund({ idempotencyKey: key('refund'), providerRef: session.providerRef }),
            'CAPABILITY_NOT_SUPPORTED',
          );
          return;
        }
        const full = await gateway.refund({
          idempotencyKey: key('refund'),
          providerRef: session.providerRef,
        });
        assert.equal(full.payment.status, 'refunded');
      },
    },
    {
      // P9-10 part 2 (ADR-0103): the read-only lookup the stuck-refund sweep relies on.
      name: 'refund lookups find a refund by its id or by our key, and never create one',
      run: async () => {
        const { gateway, driver } = harness.create();
        await driver.scriptOutcome('ref-lookup', 'succeed');
        const session = await checkout(gateway, 'ref-lookup');
        if (supports(gateway.capabilities, 'redirect_verify')) {
          await verify(gateway, session.providerRef);
        }
        if (!supports(gateway.capabilities, 'refund_full')) {
          await rejectsWith(
            gateway.retrieveRefund({
              providerRef: session.providerRef,
              idempotencyKey: key('refund'),
            }),
            'CAPABILITY_NOT_SUPPORTED',
          );
          return;
        }
        const unknownKey = key('refund');
        const before = await gateway.retrieveRefund({
          providerRef: session.providerRef,
          idempotencyKey: unknownKey,
        });
        assert.equal(before.found, false);
        assert.equal(!before.found && before.exhaustive, true);
        const refundKey = key('refund');
        const made = await gateway.refund({
          idempotencyKey: refundKey,
          providerRef: session.providerRef,
        });
        const byId = await gateway.retrieveRefund({
          providerRef: session.providerRef,
          refundRef: made.refundRef,
          idempotencyKey: refundKey,
        });
        assert.ok(byId.found, 'refund found by id');
        assert.equal(byId.refund.refundRef, made.refundRef);
        assert.equal(byId.refund.refundKey, refundKey);
        assert.deepEqual(byId.refund.amount, made.amount);
        const byKey = await gateway.retrieveRefund({
          providerRef: session.providerRef,
          idempotencyKey: refundKey,
        });
        assert.ok(byKey.found, 'refund found by key');
        assert.equal(byKey.refund.refundRef, made.refundRef);
        assert.equal(byKey.paymentRef, byId.paymentRef);
        const other = await gateway.retrieveRefund({
          providerRef: session.providerRef,
          idempotencyKey: unknownKey,
        });
        assert.equal(other.found, false);
        assert.equal(!other.found && other.unkeyed.length, 0);
      },
    },
    {
      name: 'recurring calls follow the declared recurring capability',
      run: async () => {
        const { gateway } = harness.create();
        const input = {
          idempotencyKey: key('sub'),
          amount,
          interval: 'month' as const,
          reference: 'ref-sub',
          returnUrl: 'https://app.example.invalid/billing/return',
        };
        if (!supports(gateway.capabilities, 'recurring')) {
          await rejectsWith(gateway.createSubscription(input), 'CAPABILITY_NOT_SUPPORTED');
          return;
        }
        const sub = await gateway.createSubscription(input);
        const canceled = await gateway.cancelSubscription({
          idempotencyKey: key('unsub'),
          providerRef: sub.providerRef,
        });
        assert.equal(canceled.status, 'canceled');
      },
    },
    {
      name: 'webhooks are verified before they are read, and follow the webhooks capability',
      run: async () => {
        const { gateway, driver } = harness.create();
        if (!supports(gateway.capabilities, 'webhooks') || !driver.webhook) {
          await rejectsWith(
            gateway.parseWebhook({ rawBody: '{}', headers: {} }),
            'CAPABILITY_NOT_SUPPORTED',
          );
          return;
        }
        const session = await checkout(gateway, 'ref-hook');
        const good = await driver.webhook(session.providerRef, 'payment.succeeded');
        const event = await gateway.parseWebhook(good);
        assert.equal(event.kind, 'payment.succeeded');
        assert.equal(event.providerRef, session.providerRef);
        assert.ok(event.eventId.length > 0);
        const forged = await driver.webhook(session.providerRef, 'payment.succeeded', {
          tamper: true,
        });
        await rejectsWith(gateway.parseWebhook(forged), 'WEBHOOK_SIGNATURE_INVALID');
      },
    },
    {
      name: 'errors and results carry no card data',
      run: async () => {
        const { gateway, driver } = harness.create();
        await driver.scriptOutcome('ref-pii', 'succeed');
        const session = await checkout(gateway, 'ref-pii');
        const texts = [JSON.stringify(session)];
        if (supports(gateway.capabilities, 'redirect_verify')) {
          // A verified payment is where providers hand back card details (Zarinpal: card_pan).
          texts.push(JSON.stringify(await verify(gateway, session.providerRef)));
        }
        for (const text of texts) {
          assert.doesNotMatch(text, /\b\d{13,19}\b/);
          assert.doesNotMatch(text, /cvv|cvc|pan"|card_pan|card_hash|\d{4,6}\*{2,}\d{4}/i);
        }
      },
    },
  ];
  return cases;
}
