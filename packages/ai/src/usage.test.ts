import { describe, expect, it } from 'vitest';
import {
  AI_PRICE_TABLE,
  AiUsageConfigError,
  aiUsageEnvSchema,
  costMicros,
  priceFor,
  resolveAiUsagePolicy,
} from './usage.js';

const policyOf = (raw: Record<string, string>) => resolveAiUsagePolicy(aiUsageEnvSchema.parse(raw));

describe('AI cost in integer micro-units (ADR-0062)', () => {
  const price = { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 }; // $3 / $15

  it('computes exact integer micros', () => {
    // 1M input = $3 = 3,000,000 micros; 1M output = $15.
    expect(costMicros({ inputTokens: 1_000_000, outputTokens: 0 }, price)).toBe(3_000_000);
    expect(costMicros({ inputTokens: 0, outputTokens: 1_000_000 }, price)).toBe(15_000_000);
    // 1,000 in + 500 out = 3,000 + 7,500 = 10,500 micros (= $0.0105).
    expect(costMicros({ inputTokens: 1_000, outputTokens: 500 }, price)).toBe(10_500);
    expect(Number.isInteger(costMicros({ inputTokens: 7, outputTokens: 3 }, price))).toBe(true);
  });

  it('rounds up to the next micro, never down', () => {
    // 1 input token at $3/MTok = 3 micros exactly; 1 token at $0.10/MTok = 0.1 micro → 1.
    expect(costMicros({ inputTokens: 1, outputTokens: 0 }, price)).toBe(3);
    const cheap = { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 400_000 };
    expect(costMicros({ inputTokens: 1, outputTokens: 0 }, cheap)).toBe(1);
    expect(costMicros({ inputTokens: 10, outputTokens: 0 }, cheap)).toBe(1);
    expect(costMicros({ inputTokens: 11, outputTokens: 0 }, cheap)).toBe(2);
    expect(costMicros({ inputTokens: 0, outputTokens: 0 }, cheap)).toBe(0);
    // No float drift: 0.1 + 0.2 style sums stay exact.
    expect(costMicros({ inputTokens: 3, outputTokens: 1 }, cheap)).toBe(1); // 0.3 + 0.4 → 1
    expect(costMicros({ inputTokens: 30, outputTokens: 10 }, cheap)).toBe(7); // 3 + 4
  });

  it('rejects negative, fractional and unsafe values', () => {
    expect(() => costMicros({ inputTokens: -1, outputTokens: 0 }, price)).toThrow(RangeError);
    expect(() => costMicros({ inputTokens: 1.5, outputTokens: 0 }, price)).toThrow(RangeError);
    expect(() =>
      costMicros(
        { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 },
        { inputMicrosPerMTok: 10, outputMicrosPerMTok: 0 },
      ),
    ).toThrow(RangeError);
  });

  it('prices by provider and model; fake is nominal, none is free, unknown is flagged', () => {
    expect(priceFor('fake', 'fake-1')).toEqual({ price: AI_PRICE_TABLE.fake!['*'], known: true });
    expect(priceFor('none', 'x').price).toEqual({ inputMicrosPerMTok: 0, outputMicrosPerMTok: 0 });
    expect(priceFor('vendor', 'm1')).toEqual({
      price: { inputMicrosPerMTok: 0, outputMicrosPerMTok: 0 },
      known: false,
    });
    const override = { inputMicrosPerMTok: 1, outputMicrosPerMTok: 2 };
    expect(priceFor('fake', 'fake-1', AI_PRICE_TABLE, override)).toEqual({
      price: override,
      known: true,
    });
  });
});

describe('AI usage policy from env (ADR-0062)', () => {
  it('has conservative defaults and no budget cap', () => {
    expect(policyOf({})).toEqual({
      limits: {
        dailyRequests: 50,
        dailyTokens: 100_000,
        monthlyRequests: 1_000,
        monthlyTokens: 1_000_000,
      },
      ratePerMinute: 10,
      reserveTokens: 2_000,
      budgetMonthlyMicros: null,
      currency: 'USD',
      priceOverride: null,
    });
  });

  it('reads limits, the budget (0 = kill switch) and a price override', () => {
    const policy = policyOf({
      AI_QUOTA_DAILY_REQUESTS: '3',
      AI_QUOTA_MONTHLY_TOKENS: '5000',
      AI_RATE_LIMIT_PER_MINUTE: '2',
      AI_BUDGET_MONTHLY_MICROS: '0',
      AI_COST_CURRENCY: 'EUR',
      AI_PRICE_INPUT_MICROS_PER_MTOK: '1000',
      AI_PRICE_OUTPUT_MICROS_PER_MTOK: '2000',
    });
    expect(policy.limits.dailyRequests).toBe(3);
    expect(policy.limits.monthlyTokens).toBe(5000);
    expect(policy.ratePerMinute).toBe(2);
    expect(policy.budgetMonthlyMicros).toBe(0);
    expect(policy.currency).toBe('EUR');
    expect(policy.priceOverride).toEqual({ inputMicrosPerMTok: 1000, outputMicrosPerMTok: 2000 });
    expect(policyOf({ AI_BUDGET_MONTHLY_MICROS: '' }).budgetMonthlyMicros).toBeNull();
  });

  it('rejects invalid values and a half price override', () => {
    expect(() => aiUsageEnvSchema.parse({ AI_QUOTA_DAILY_REQUESTS: '-1' })).toThrow();
    expect(() => aiUsageEnvSchema.parse({ AI_RATE_LIMIT_PER_MINUTE: '0' })).toThrow();
    expect(() => aiUsageEnvSchema.parse({ AI_COST_CURRENCY: 'usd' })).toThrow();
    expect(() => aiUsageEnvSchema.parse({ AI_BUDGET_MONTHLY_MICROS: '1.5' })).toThrow();
    expect(() => policyOf({ AI_PRICE_INPUT_MICROS_PER_MTOK: '5' })).toThrow(AiUsageConfigError);
  });
});
