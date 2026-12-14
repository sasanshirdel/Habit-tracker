import { describe, expect, it } from 'vitest';
import { NO_AI_OVERRIDES } from '../ai/index.js';
import { redactAuditPayload } from './admin-audit.js';
import {
  addGroup,
  countsBy,
  dailyCounts,
  emptyCounts,
  errorCounts,
  modelRefusal,
  overridesAudit,
  overridesFromInput,
  sameOverrides,
  usageWindow,
  type AiLedgerGroup,
} from './admin-ai.policy.js';
import {
  adminAiConfigBodySchema,
  adminAiPromptActivateBodySchema,
  adminAiUsageQuerySchema,
} from './admin-ai.schemas.js';

const group = (over: Partial<AiLedgerGroup>): AiLedgerGroup => ({
  day: '2027-01-10',
  provider: 'fake',
  model: 'fake-1',
  feature: 'coach_chat',
  status: 'succeeded',
  errorCode: null,
  currency: 'USD',
  count: 1,
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  costMicros: 3,
  ...over,
});

const validBody = {
  providerEnabled: true,
  model: null,
  limits: { dailyRequests: 20, dailyTokens: null, monthlyRequests: null, monthlyTokens: 5_000 },
  ratePerMinute: null,
  budgetMonthlyMicros: 1_000_000,
  reason: 'Tighten limits during launch',
  requestKey: '0190a5b1-7c2d-7e3f-8a4b-5c6d7e8f9a0b',
};

describe('AI console usage window (ADR-0096)', () => {
  it('covers the last N whole UTC days, today included', () => {
    const w = usageWindow(new Date('2027-01-10T23:59:59Z'), 7);
    expect([w.fromDay, w.toDay]).toEqual(['2027-01-04', '2027-01-10']);
    expect(w.from.toISOString()).toBe('2027-01-04T00:00:00.000Z');
    expect(w.toExclusive.toISOString()).toBe('2027-01-11T00:00:00.000Z');
    const one = usageWindow(new Date('2027-01-10T00:00:00Z'), 1);
    expect([one.fromDay, one.toDay]).toEqual(['2027-01-10', '2027-01-10']);
  });
});

describe('AI console aggregation (ADR-0096)', () => {
  it('counts outcomes, refusals and tokens; cost per currency, never summed across currencies', () => {
    const counts = emptyCounts();
    for (const g of [
      group({ count: 3 }),
      group({ status: 'failed', errorCode: 'AI_TIMEOUT', count: 2, costMicros: 0 }),
      group({ status: 'failed', errorCode: 'AI_CONTENT_BLOCKED', count: 1, costMicros: 0 }),
      group({ status: 'blocked_quota', errorCode: 'AI_QUOTA_EXCEEDED', count: 4, totalTokens: 0 }),
      group({ currency: 'EUR', costMicros: 7 }),
    ]) {
      addGroup(counts, g);
    }
    expect(counts).toMatchObject({
      requests: 11,
      succeeded: 4,
      failed: 3,
      blocked: 4,
      contentRefused: 1,
    });
    expect(counts.cost).toEqual([
      { currency: 'EUR', micros: 7 },
      { currency: 'USD', micros: 6 },
    ]);
  });

  it('fills every day of the window (zeros where nothing happened), oldest first', () => {
    const days = dailyCounts([group({ day: '2027-01-09', count: 2 })], '2027-01-08', 3);
    expect(days.map((d) => [d.day, d.requests])).toEqual([
      ['2027-01-08', 0],
      ['2027-01-09', 2],
      ['2027-01-10', 0],
    ]);
  });

  it('groups by key in a stable order and ranks error codes by frequency', () => {
    const groups = [
      group({ model: 'b' }),
      group({ model: 'a', count: 2 }),
      group({ status: 'failed', errorCode: 'AI_TIMEOUT', count: 1 }),
      group({ status: 'failed', errorCode: 'AI_UNAVAILABLE', count: 3 }),
    ];
    expect([...countsBy(groups, (g) => g.model ?? '').keys()]).toEqual(['a', 'b', 'fake-1']);
    expect(errorCounts(groups)).toEqual([
      { code: 'AI_UNAVAILABLE', count: 3 },
      { code: 'AI_TIMEOUT', count: 1 },
    ]);
  });
});

describe('AI console configuration rules (ADR-0096)', () => {
  it('a model can only be one of the server-configured options', () => {
    expect(modelRefusal(null, [])).toBeNull();
    expect(modelRefusal('fake-2', ['fake-1', 'fake-2'])).toBeNull();
    expect(modelRefusal('gpt-x', ['fake-1'])).toBe('model_not_configured');
    expect(modelRefusal('fake-1', [])).toBe('model_not_configured');
  });

  it('maps the body to overrides and to a flat audit state that survives redaction', () => {
    const overrides = overridesFromInput(adminAiConfigBodySchema.parse(validBody));
    expect(overrides).toEqual({
      providerEnabled: true,
      model: null,
      dailyRequests: 20,
      dailyTokens: null,
      monthlyRequests: null,
      monthlyTokens: 5_000,
      ratePerMinute: null,
      budgetMonthlyMicros: 1_000_000,
    });
    // Token limits are numbers, not secrets: the redaction guard keeps them readable.
    expect(redactAuditPayload(overridesAudit(overrides))).toEqual(overridesAudit(overrides));
    expect(sameOverrides(overrides, overrides)).toBe(true);
    expect(sameOverrides(overrides, NO_AI_OVERRIDES)).toBe(false);
  });

  it('refuses out-of-range values, unknown keys, a missing reason or request key', () => {
    const bad = [
      { ...validBody, limits: { ...validBody.limits, dailyRequests: 100_001 } },
      { ...validBody, limits: { ...validBody.limits, monthlyTokens: -1 } },
      { ...validBody, ratePerMinute: 0 },
      { ...validBody, budgetMonthlyMicros: Number.MAX_SAFE_INTEGER + 2 },
      { ...validBody, model: 'bad model!' },
      { ...validBody, apiKey: 'sk-live-should-never-be-accepted' },
      { ...validBody, reason: 'x' },
      { ...validBody, requestKey: 'not-a-uuid' },
    ];
    for (const body of bad) expect(adminAiConfigBodySchema.safeParse(body).success).toBe(false);
    expect(
      adminAiPromptActivateBodySchema.safeParse({
        version: 0,
        reason: 'roll back',
        requestKey: validBody.requestKey,
      }).success,
    ).toBe(false);
    expect(adminAiUsageQuerySchema.parse({})).toEqual({ days: 30 });
    expect(adminAiUsageQuerySchema.parse({ days: '7' })).toEqual({ days: 7 });
    expect(adminAiUsageQuerySchema.safeParse({ days: '8' }).success).toBe(false);
  });
});
