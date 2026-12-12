import { describe, expect, it } from 'vitest';
import {
  formatCount,
  formatMicros,
  formatMinor,
  formatRate,
  minorToDecimal,
  periodQuery,
} from './money';

describe('minorToDecimal', () => {
  it('scales integer strings exactly, beyond 2^53', () => {
    expect(minorToDecimal('499', 2)).toBe('4.99');
    expect(minorToDecimal('5', 2)).toBe('0.05');
    expect(minorToDecimal('0', 2)).toBe('0.00');
    expect(minorToDecimal('12083333', 0)).toBe('12083333');
    expect(minorToDecimal('9007199254740993', 2)).toBe('90071992547409.93');
    expect(minorToDecimal('1500', 6)).toBe('0.001500');
    expect(() => minorToDecimal('4.99', 2)).toThrow(RangeError);
  });
});

describe('locale formatting', () => {
  it('formats minor units per currency in en and fa', () => {
    expect(formatMinor('2330', 'USD', 'en')).toBe('$23.30');
    expect(formatMinor('12083333', 'IRR', 'en')).toMatch(/12,083,333/);
    expect(formatMinor('12083333', 'IRR', 'en')).not.toMatch(/\./);
    // Persian digits and separators in fa.
    expect(formatMinor('12083333', 'IRR', 'fa')).toContain('۱۲٬۰۸۳٬۳۳۳');
    expect(formatMinor('2330', 'USD', 'fa')).toContain('۲۳٫۳۰');
  });

  it('formats AI cost micro-units, counts and rates', () => {
    expect(formatMicros('2000', 'USD', 'en')).toBe('$0.002');
    expect(formatMicros('1234567', 'USD', 'en')).toBe('$1.2346');
    expect(formatCount(1234, 'fa')).toBe('۱٬۲۳۴');
    expect(formatCount('9007199254740993', 'en')).toBe('9,007,199,254,740,993');
    expect(formatRate(0.3333, 'en')).toBe('33.33%');
    expect(formatRate(0.075, 'fa')).toContain('۷٫۵');
  });
});

describe('periodQuery', () => {
  it('is the inclusive UTC days ending today', () => {
    expect(periodQuery(7, new Date('2026-12-12T23:30:00Z'))).toEqual({
      from: '2026-12-06',
      to: '2026-12-12',
    });
    expect(periodQuery(30, new Date('2026-03-01T00:00:00Z'))).toEqual({
      from: '2026-01-31',
      to: '2026-03-01',
    });
  });
});
