/**
 * Money and period helpers of the owner dashboard (P10-06 part 2). The API sends money as integer
 * minor units in a decimal string per currency (ADR-0074: whole rials for IRR, cents for USD;
 * AI cost in micro-units); the console turns that into an exact decimal string and lets `Intl`
 * format it for the locale — never through a floating-point division, and never summing
 * currencies.
 */

/** Minor-unit exponent of each currency we sell (IRR is kept in whole rials, ADR-0079). */
export const CURRENCY_EXPONENT: Readonly<Record<string, number>> = { IRR: 0, USD: 2 };

/** `minor` (an integer string) scaled down by `exponent` as an exact decimal string. */
export function minorToDecimal(minor: string, exponent: number): string {
  if (!/^-?\d+$/.test(minor)) throw new RangeError(`not an integer: ${minor}`);
  const negative = minor.startsWith('-');
  const digits = (negative ? minor.slice(1) : minor).replace(/^0+(?=\d)/, '');
  if (exponent <= 0) return `${negative ? '-' : ''}${digits}`;
  const padded = digits.padStart(exponent + 1, '0');
  const whole = padded.slice(0, -exponent);
  const fraction = padded.slice(-exponent);
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** BCP 47 tag for number formatting: Persian digits in fa. */
export const numberLocale = (locale: string) => (locale === 'fa' ? 'fa-IR' : 'en-US');

/** An amount in minor units, formatted for the locale with its currency. */
export function formatMinor(minor: string, currency: string, locale: string): string {
  const exponent = CURRENCY_EXPONENT[currency] ?? 2;
  return new Intl.NumberFormat(numberLocale(locale), {
    style: 'currency',
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  }).format(minorToDecimal(minor, exponent) as unknown as number);
}

/** An AI cost in micro-units (10⁻⁶ of the currency), up to 4 decimals. */
export function formatMicros(micros: string, currency: string, locale: string): string {
  return new Intl.NumberFormat(numberLocale(locale), {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(minorToDecimal(micros, 6) as unknown as number);
}

/** A count (number or integer string) with the locale's digits and grouping. */
export function formatCount(value: number | string, locale: string): string {
  return new Intl.NumberFormat(numberLocale(locale), { maximumFractionDigits: 0 }).format(
    value as unknown as number,
  );
}

/** A 0..1 rate as a percentage with up to two decimals. */
export function formatRate(rate: number, locale: string): string {
  return new Intl.NumberFormat(numberLocale(locale), {
    style: 'percent',
    maximumFractionDigits: 2,
  }).format(rate);
}

/** The period choices of the overview, in days ending today (UTC). */
export const PERIOD_CHOICES = [7, 30, 90, 365] as const;
export type PeriodChoice = (typeof PERIOD_CHOICES)[number];

/** `{ from, to }` (inclusive UTC days) for the last `days` days ending on `now`'s UTC day. */
export function periodQuery(days: PeriodChoice, now: Date): { from: string; to: string } {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { from: day(now.getTime() - (days - 1) * 86_400_000), to: day(now.getTime()) };
}
