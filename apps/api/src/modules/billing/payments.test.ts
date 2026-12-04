import { SUBSCRIPTION_EVENTS } from '@habit/shared-types';
import { PAYMENT_LIFECYCLE_EVENTS, isPaymentError, money } from '@habit/payments';
import { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import {
  lifecycleInputForPayment,
  paymentProviders,
  PAYMENT_REGISTRY,
} from './payments.providers.js';
import { nextStatus } from './subscription-lifecycle.js';

describe('payments wiring (P9-04, ADR-0077)', () => {
  it('every lifecycle event the payment layer emits is a P9-03 subscription event', () => {
    for (const event of PAYMENT_LIFECYCLE_EVENTS) {
      expect(SUBSCRIPTION_EVENTS as readonly string[]).toContain(event);
    }
  });

  it('maps verified outcomes to lifecycle inputs with idempotent event keys', () => {
    const verified = lifecycleInputForPayment(
      {
        source: 'payment',
        status: 'succeeded',
        purpose: 'initial',
        provider: 'fake',
        ref: 'fake_pay_000001',
      },
      new Date('2027-01-05T00:00:00Z'),
    );
    expect(verified).toEqual({
      event: 'activate',
      eventKey: 'pay:fake:fake_pay_000001:verify.succeeded',
      source: 'future_provider',
      periodEnd: new Date('2027-01-05T00:00:00Z'),
    });
    const again = lifecycleInputForPayment({
      source: 'payment',
      status: 'succeeded',
      purpose: 'initial',
      provider: 'fake',
      ref: 'fake_pay_000001',
    });
    expect(again?.eventKey).toBe(verified?.eventKey);
    expect(
      lifecycleInputForPayment({
        source: 'webhook',
        kind: 'subscription.renewal_failed',
        purpose: 'renewal',
        provider: 'fake',
        ref: 'fake_evt_000009',
      }),
    ).toMatchObject({
      event: 'payment_failed',
      eventKey: 'pay:fake:fake_evt_000009:subscription.renewal_failed',
    });
    expect(
      lifecycleInputForPayment({
        source: 'payment',
        status: 'pending',
        purpose: 'initial',
        provider: 'fake',
        ref: 'r',
      }),
    ).toBeNull();
  });

  it('mapped events are legal P9-03 transitions from the expected states', () => {
    const ctx = { renewal: 'manual' as const, endsAt: new Date('2027-01-01T00:00:00Z') };
    expect(nextStatus(null, 'activate', ctx)).toBe('active');
    expect(nextStatus('active', 'renew', ctx)).toBe('active');
    expect(nextStatus('past_due', 'recover', ctx)).toBe('active');
    expect(nextStatus('active', 'payment_failed', ctx)).toBe('past_due');
    expect(nextStatus('active', 'refund', ctx)).toBe('refunded');
    expect(nextStatus('active', 'cancel', ctx)).toBe('canceled');
  });

  it('the registry provider defaults to none: every call is PAYMENT_PROVIDER_UNAVAILABLE', async () => {
    const values: Record<string, unknown> = { NODE_ENV: 'test' };
    const config = { get: (k: string) => values[k] } as unknown as ConfigService;
    const provider = paymentProviders[0] as {
      provide: symbol;
      useFactory: (c: ConfigService) => unknown;
    };
    expect(provider.provide).toBe(PAYMENT_REGISTRY);
    const registry = provider.useFactory(config) as import('@habit/payments').PaymentRegistry;
    expect(registry.forCurrency('IRR').id).toBe('none');
    const error = await registry
      .forCurrency('IRR')
      .createCheckout({
        idempotencyKey: 'chk-00000001',
        amount: money(1_990_000, 'IRR'),
        purpose: 'initial',
        reference: 'r',
        returnUrl: 'https://app.example.invalid/return',
      })
      .catch((e: unknown) => e);
    expect(isPaymentError(error, 'PAYMENT_PROVIDER_UNAVAILABLE')).toBe(true);
  });

  it('the registry provider builds the fake in test when configured', () => {
    const values: Record<string, unknown> = {
      NODE_ENV: 'test',
      PAYMENTS_PROVIDER: 'fake',
      PAYMENTS_FAKE_WEBHOOK_SECRET: 'fake-webhook-secret-for-unit-tests-0123456789',
    };
    const config = { get: (k: string) => values[k] } as unknown as ConfigService;
    const provider = paymentProviders[0] as { useFactory: (c: ConfigService) => unknown };
    const registry = provider.useFactory(config) as import('@habit/payments').PaymentRegistry;
    expect(registry.forCurrency('USD').supports('one_time')).toBe(true);
  });
});
