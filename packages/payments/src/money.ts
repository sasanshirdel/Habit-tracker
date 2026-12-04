import { PaymentError } from './errors.js';

/**
 * Money (ADR-0077 §5, same rule as the plan catalogue in ADR-0074): an **integer** amount in the
 * currency's minor unit plus an ISO 4217 code. No floats anywhere in the payment layer.
 *
 * IRR has no minor unit in practice, so `amountMinor` is whole rials; Toman (÷10) is presentation
 * only and never stored or sent. USD is cents.
 */
export const PAYMENT_CURRENCIES = ['IRR', 'USD'] as const;
export type PaymentCurrency = (typeof PAYMENT_CURRENCIES)[number];

export interface Money {
  readonly amountMinor: number;
  readonly currency: PaymentCurrency;
}

export function isPaymentCurrency(value: unknown): value is PaymentCurrency {
  return typeof value === 'string' && (PAYMENT_CURRENCIES as readonly string[]).includes(value);
}

/**
 * Builds a validated {@link Money} (zero allowed, e.g. "refunded so far"); throws
 * `PAYMENT_INVALID_REQUEST` on a float, a negative amount or an unknown currency.
 */
export function money(amountMinor: number, currency: string): Money {
  assertMoney({ amountMinor, currency } as Money, { positive: false });
  return Object.freeze({ amountMinor, currency: currency as PaymentCurrency });
}

/**
 * A charge or refund amount: a safe, non-negative integer in a known currency. `positive` (the
 * default) additionally rejects zero, which no provider accepts as a charge.
 */
export function assertMoney(value: Money, opts: { positive?: boolean; field?: string } = {}): void {
  const field = opts.field ?? 'amount';
  if (
    value === null ||
    typeof value !== 'object' ||
    !Number.isSafeInteger(value.amountMinor) ||
    value.amountMinor < 0 ||
    ((opts.positive ?? true) && value.amountMinor === 0)
  ) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', {
      details: { field: `${field}.amountMinor`, reason: 'not_a_positive_integer' },
    });
  }
  if (!isPaymentCurrency(value.currency)) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', {
      details: { field: `${field}.currency`, reason: 'unknown_currency' },
    });
  }
}

export function sameCurrency(a: Money, b: Money): boolean {
  return a.currency === b.currency;
}

export function addMoney(a: Money, b: Money): Money {
  if (!sameCurrency(a, b)) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', { details: { reason: 'currency_mismatch' } });
  }
  return money(a.amountMinor + b.amountMinor, a.currency);
}

export function subtractMoney(a: Money, b: Money): Money {
  if (!sameCurrency(a, b)) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', { details: { reason: 'currency_mismatch' } });
  }
  const amountMinor = a.amountMinor - b.amountMinor;
  if (amountMinor < 0) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', { details: { reason: 'negative_result' } });
  }
  return Object.freeze({ amountMinor, currency: a.currency });
}

export function equalMoney(a: Money, b: Money): boolean {
  return a.amountMinor === b.amountMinor && a.currency === b.currency;
}
