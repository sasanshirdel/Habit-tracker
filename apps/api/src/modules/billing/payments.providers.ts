import { Logger, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createPaymentRegistry,
  lifecycleEventFor,
  paymentEventKey,
  resolvePaymentsConfig,
  type PaymentCallEvent,
  type PaymentOutcome,
  type PaymentRegistry,
  type PaymentsConfig,
} from '@habit/payments';
import type { BaseEnv } from '../../config/env.js';
import type { LifecycleEventInput } from './subscription-lifecycle.service.js';

/**
 * Payment layer wiring (backlog P9-04, ADR-0077). Inject `PAYMENT_REGISTRY` and ask it for a
 * `PaymentGateway` (`forCurrency`, `byProvider`); never construct an adapter. With the default
 * `PAYMENTS_PROVIDER=none` every gateway answers `PAYMENT_PROVIDER_UNAVAILABLE`. Used by the
 * webhook route and the reconciliation (P9-07, ADR-0078) and the provider return callback
 * (P9-05, ADR-0079: Zarinpal; P9-06, ADR-0080: Stripe); checkout endpoints are P9-08.
 */
export const PAYMENT_REGISTRY = Symbol('PAYMENT_REGISTRY');

export function paymentsConfigFromEnv(config: ConfigService<BaseEnv, true>): PaymentsConfig {
  return resolvePaymentsConfig({
    NODE_ENV: config.get('NODE_ENV', { infer: true }),
    PAYMENTS_PROVIDER: config.get('PAYMENTS_PROVIDER', { infer: true }),
    PAYMENTS_PROVIDER_IRR: config.get('PAYMENTS_PROVIDER_IRR', { infer: true }),
    PAYMENTS_PROVIDER_USD: config.get('PAYMENTS_PROVIDER_USD', { infer: true }),
    PAYMENTS_FAKE_WEBHOOK_SECRET: config.get('PAYMENTS_FAKE_WEBHOOK_SECRET', { infer: true }),
    PAYMENTS_ZARINPAL_MERCHANT_ID: config.get('PAYMENTS_ZARINPAL_MERCHANT_ID', { infer: true }),
    PAYMENTS_ZARINPAL_MODE: config.get('PAYMENTS_ZARINPAL_MODE', { infer: true }),
    PAYMENTS_ZARINPAL_PRODUCTION_APPROVED: config.get('PAYMENTS_ZARINPAL_PRODUCTION_APPROVED', {
      infer: true,
    }),
    PAYMENTS_ZARINPAL_CURRENCY: config.get('PAYMENTS_ZARINPAL_CURRENCY', { infer: true }),
    PAYMENTS_ZARINPAL_TIMEOUT_MS: config.get('PAYMENTS_ZARINPAL_TIMEOUT_MS', { infer: true }),
    PAYMENTS_STRIPE_SECRET_KEY: config.get('PAYMENTS_STRIPE_SECRET_KEY', { infer: true }),
    PAYMENTS_STRIPE_WEBHOOK_SECRET: config.get('PAYMENTS_STRIPE_WEBHOOK_SECRET', { infer: true }),
    PAYMENTS_STRIPE_PRICE_PRO_MONTHLY: config.get('PAYMENTS_STRIPE_PRICE_PRO_MONTHLY', {
      infer: true,
    }),
    PAYMENTS_STRIPE_PRICE_PRO_YEARLY: config.get('PAYMENTS_STRIPE_PRICE_PRO_YEARLY', {
      infer: true,
    }),
    PAYMENTS_STRIPE_MODE: config.get('PAYMENTS_STRIPE_MODE', { infer: true }),
    PAYMENTS_STRIPE_PRODUCTION_APPROVED: config.get('PAYMENTS_STRIPE_PRODUCTION_APPROVED', {
      infer: true,
    }),
    PAYMENTS_STRIPE_TIMEOUT_MS: config.get('PAYMENTS_STRIPE_TIMEOUT_MS', { infer: true }),
  });
}

const logger = new Logger('Payments');

/** One metadata-only line per provider call; `PaymentCallEvent` has no field for payloads. */
export function logPaymentCall(event: PaymentCallEvent): void {
  if (event.outcome === 'error') logger.warn(event);
  else logger.debug(event);
}

export const paymentProviders: Provider[] = [
  {
    provide: PAYMENT_REGISTRY,
    inject: [ConfigService],
    useFactory: (config: ConfigService<BaseEnv, true>): PaymentRegistry =>
      createPaymentRegistry(paymentsConfigFromEnv(config), { log: logPaymentCall }),
  },
];

/**
 * A verified adapter outcome → the P9-03 lifecycle input (ADR-0077 §10), or `null` when the
 * outcome changes no state (pending, canceled checkout, declined first payment, partial refund).
 * The `eventKey` is derived from the provider event / payment reference, so a replayed webhook or
 * a second verify of the same payment is a lifecycle replay and changes nothing (ADR-0076).
 *
 * Callers pass only outcomes from a **server-side** verify, status lookup or signature-checked
 * webhook — never from client redirect parameters.
 */
export function lifecycleInputForPayment(
  outcome: PaymentOutcome & { readonly provider: string; readonly ref: string },
  periodEnd?: Date | null,
): Pick<LifecycleEventInput, 'event' | 'eventKey' | 'source' | 'periodEnd'> | null {
  const event = lifecycleEventFor(outcome);
  if (event === null) return null;
  const kind = outcome.source === 'webhook' ? outcome.kind : `verify.${outcome.status}`;
  return {
    event,
    eventKey: paymentEventKey(outcome.provider, outcome.ref, kind),
    source: 'future_provider',
    ...(periodEnd === undefined ? {} : { periodEnd }),
  };
}
