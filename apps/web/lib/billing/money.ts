import { PLAN_CURRENCY_MINOR_DIGITS, type PlanCurrency } from '@habit/shared-types';

/**
 * Money on the customer billing page (backlog P9-08 part 2, ADR-0100). The API sends every amount
 * as integer minor units of one currency (ADR-0074): IRR in whole **rials**, USD in **cents**.
 * The page never converts between currencies, never sums them and never divides in floating
 * point: amounts become an exact decimal string first and `Intl` only formats it.
 *
 * IRR is shown in **Toman** (rials ÷ 10, ROADMAP decisions #64 (3) and #69 (4)) in both
 * languages, with the exact value (no rounding to thousands); the localized unit word comes from
 * the messages (`settings.billing.money.toman`). USD uses the locale's currency format.
 */

/** BCP 47 tag for number formatting: Persian digits and grouping in `fa`. */
export const numberLocale = (locale: string): string => (locale === 'fa' ? 'fa-IR' : 'en-US');

/** `minor` (a safe non-negative or negative integer) scaled down by `exponent`, exactly. */
export function minorToDecimal(minor: number, exponent: number): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError(`not a safe integer: ${minor}`);
  const negative = minor < 0;
  const digits = String(Math.abs(minor));
  if (exponent <= 0) return `${negative ? '-' : ''}${digits}`;
  const padded = digits.padStart(exponent + 1, '0');
  return `${negative ? '-' : ''}${padded.slice(0, -exponent)}.${padded.slice(-exponent)}`;
}

/** A decimal string formatted by `Intl` (strings keep every digit; no float conversion). */
function formatDecimal(decimal: string, locale: string, options: Intl.NumberFormatOptions) {
  // `Intl.NumberFormat#format` accepts decimal strings exactly (ES2023 Intl.NumberFormat v3).
  return new Intl.NumberFormat(numberLocale(locale), options).format(decimal as unknown as number);
}

/**
 * The amount of `minor` rials in Toman as a localized number without unit, e.g. `۳۰۰٬۰۰۰`.
 * A rial amount that is not a multiple of 10 keeps its fraction (`1.5`), so nothing is hidden.
 */
export function tomanNumber(minorRials: number, locale: string): string {
  const decimal = minorToDecimal(minorRials, 1).replace(/\.0$/, '');
  return formatDecimal(decimal, locale, { maximumFractionDigits: 1 });
}

/**
 * `amountMinor` of `currency` as the page shows it. `toman` turns the localized Toman number into
 * the message with its unit word (from `settings.billing.money.toman`).
 */
export function formatMoney(
  amountMinor: number,
  currency: PlanCurrency,
  locale: string,
  toman: (amount: string) => string,
): string {
  if (currency === 'IRR') return toman(tomanNumber(amountMinor, locale));
  const exponent = PLAN_CURRENCY_MINOR_DIGITS[currency];
  return formatDecimal(minorToDecimal(amountMinor, exponent), locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  });
}
