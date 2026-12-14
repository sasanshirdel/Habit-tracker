import {
  AiError,
  createAiProvider,
  FakeAiAdapter,
  NoneAiAdapter,
  resolveAiUsagePolicy,
  aiUsageEnvSchema,
  type AiProvider,
  type AiUsagePolicy,
} from '@habit/ai';
import type { AiUsageResponse } from '@habit/shared-types';
import type { z } from 'zod';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  MemoryRateLimitStore,
  RateLimitStoreUnavailableError,
  type RateLimitStore,
} from '../../rate-limit/index.js';
import { AiGateway, type AiUsageEvent } from './ai-gateway.js';
import {
  effectiveAiSettings,
  NO_AI_OVERRIDES,
  overridesOf,
  type AiRuntimeOverrides,
} from './ai-runtime-settings.js';
import { aiUsagePeriods, nextUtcMonth, secondsUntil } from './ai-usage.periods.js';
import { aiUsageSchema } from './ai.schemas.js';
import type {
  AiBlockedEvent,
  AiReservation,
  AiReserveOutcome,
  AiSettlement,
  AiUsageStore,
} from './ai-usage.store.js';

describe('AI quota periods (ADR-0062 §3)', () => {
  it('uses the local day in the user time zone, not UTC', () => {
    // 21:00 UTC on 3 Dec = 00:30 on 4 Dec in Tehran (UTC+03:30).
    const p = aiUsagePeriods(new Date('2026-12-03T21:00:00Z'), 'Asia/Tehran', 'gregorian');
    expect(p.today).toBe('2026-12-04');
    expect(p.day).toEqual({
      start: '2026-12-04',
      end: '2026-12-04',
      resetsAt: '2026-12-04T20:30:00.000Z',
    });
    expect(p.month).toMatchObject({ start: '2026-12-01', end: '2026-12-31' });
    expect(p.month.resetsAt).toBe('2026-12-31T20:30:00.000Z');
    // The global budget runs on the UTC month.
    expect(p.budgetMonth).toBe('2026-12-01');
    expect(nextUtcMonth(p.budgetMonth)).toBe('2027-01-01T00:00:00.000Z');
  });

  it('uses Solar Hijri months in Tehran (Farvardin: 31 days; Esfand: 29 or 30)', () => {
    // 1 Farvardin 1405 = 21 March 2026.
    const nowruz = aiUsagePeriods(new Date('2026-03-21T08:00:00Z'), 'Asia/Tehran', 'solar_hijri');
    expect(nowruz.month).toEqual({
      start: '2026-03-21',
      end: '2026-04-20',
      resetsAt: '2026-04-20T20:30:00.000Z',
    });
    // The last minutes of Esfand 1404 (local 23:50 on 20 March) are still the old month.
    const esfand = aiUsagePeriods(new Date('2026-03-20T20:20:00Z'), 'Asia/Tehran', 'solar_hijri');
    expect(esfand.today).toBe('2026-03-20');
    expect(esfand.month.end).toBe('2026-03-20');
    expect(esfand.month.resetsAt).toBe('2026-03-20T20:30:00.000Z');
    const length = (Date.parse(esfand.month.end) - Date.parse(esfand.month.start)) / 86_400_000 + 1;
    expect([29, 30]).toContain(length);
    // Mehr (month 7) onwards has 30 days: 1 Mehr 1405 = 23 September 2026.
    const mehr = aiUsagePeriods(new Date('2026-09-30T12:00:00Z'), 'Asia/Tehran', 'solar_hijri');
    expect(mehr.month).toMatchObject({ start: '2026-09-23', end: '2026-10-22' });
    // The same instant in the Gregorian calendar is September.
    const greg = aiUsagePeriods(new Date('2026-09-30T12:00:00Z'), 'Asia/Tehran', 'gregorian');
    expect(greg.month).toMatchObject({ start: '2026-09-01', end: '2026-09-30' });
  });

  it('resets at local midnight across DST changes (Los Angeles)', () => {
    const la = (iso: string) => aiUsagePeriods(new Date(iso), 'America/Los_Angeles', 'gregorian');
    // Sat 7 March 2026 (PST, UTC−8) ends at midnight PST.
    expect(la('2026-03-07T20:00:00Z').day.resetsAt).toBe('2026-03-08T08:00:00.000Z');
    // Sun 8 March is 23 hours long (clocks jump at 02:00): it ends at midnight PDT (UTC−7).
    const spring = la('2026-03-08T20:00:00Z');
    expect(spring.today).toBe('2026-03-08');
    expect(spring.day.resetsAt).toBe('2026-03-09T07:00:00.000Z');
    // Sun 1 November is 25 hours long: it ends at midnight PST.
    const fall = la('2026-11-01T20:00:00Z');
    expect(fall.day.resetsAt).toBe('2026-11-02T08:00:00.000Z');
    // October (PDT) ends at local midnight 1 November, still PDT.
    expect(la('2026-10-15T20:00:00Z').month.resetsAt).toBe('2026-11-01T07:00:00.000Z');
    // Late evening local = next UTC day, same local day and UTC month for the budget.
    const evening = la('2026-03-01T06:30:00Z'); // 28 Feb 22:30 PST
    expect(evening.today).toBe('2026-02-28');
    expect(evening.month).toMatchObject({ start: '2026-02-01', end: '2026-02-28' });
    expect(evening.budgetMonth).toBe('2026-03-01');
  });

  it('rounds Retry-After up and never below 1 second', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    expect(secondsUntil(now, '2026-01-01T00:00:01.200Z')).toBe(2);
    expect(secondsUntil(now, '2026-01-01T00:00:00.000Z')).toBe(1);
    expect(secondsUntil(now, '2025-12-31T00:00:00.000Z')).toBe(1);
  });
});

/** In-memory stand-in for the PostgreSQL store: records the calls the gateway makes. */
class FakeStore {
  spent = 0;
  reservations: AiReservation[] = [];
  settlements: AiSettlement[] = [];
  blocked: AiBlockedEvent[] = [];
  outcome: AiReserveOutcome = { ok: true, eventId: 'e1' };

  async preferences() {
    return { timeZone: 'Asia/Tehran', calendar: 'solar_hijri' as const };
  }
  async budgetSpent() {
    return this.spent;
  }
  async reserve(r: AiReservation) {
    this.reservations.push(r);
    return this.outcome;
  }
  async settle(_id: string, s: AiSettlement) {
    this.settlements.push(s);
    return true;
  }
  async recordBlocked(e: AiBlockedEvent) {
    this.blocked.push(e);
  }
  async counters() {
    return { day: { requests: 2, tokens: 30 }, month: { requests: 5, tokens: 90 } };
  }
}

const NOW = new Date('2026-12-03T10:00:00Z');
const policyOf = (raw: Record<string, string> = {}): AiUsagePolicy =>
  resolveAiUsagePolicy(aiUsageEnvSchema.parse(raw));

function setup(
  options: {
    provider?: AiProvider;
    policy?: AiUsagePolicy;
    rateLimit?: RateLimitStore;
    runtime?: Partial<AiRuntimeOverrides>;
    modelOptions?: readonly string[];
  } = {},
) {
  const store = new FakeStore();
  const events: AiUsageEvent[] = [];
  const gateway = new AiGateway({
    provider: options.provider ?? createAiProvider(new FakeAiAdapter()),
    store: store as unknown as AiUsageStore,
    rateLimit: options.rateLimit ?? new MemoryRateLimitStore(() => NOW.getTime()),
    policy: options.policy ?? policyOf(),
    sink: { record: (e) => events.push(e) },
    now: () => NOW,
    ...(options.runtime
      ? {
          runtime: { read: async () => ({ ...NO_AI_OVERRIDES, ...options.runtime }) },
          modelOptions: options.modelOptions ?? ['fake-1'],
        }
      : {}),
  });
  return { gateway, store, events };
}

const ctx = { userId: '00000000-0000-7000-8000-000000000001', feature: 'coach_chat' as const };
const hello = (p: AiProvider) => p.chat([{ role: 'user', content: 'hello' }]);

async function refusal(promise: Promise<unknown>): Promise<ApiException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiException) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('AiGateway (ADR-0062 §5)', () => {
  it('reserves, calls, then settles with actual tokens and integer cost', async () => {
    const { gateway, store, events } = setup();
    const result = await gateway.run(
      { ...ctx, prompt: { key: 'coach.chat', version: 3 }, estimatedTokens: 500 },
      hello,
    );
    expect(result.text).toBeTypeOf('string');
    const [r] = store.reservations;
    expect(r).toMatchObject({
      feature: 'coach_chat',
      provider: 'fake',
      model: 'fake-1',
      promptKey: 'coach.chat',
      promptVersion: 3,
      tokens: 500,
      // 500 tokens at the fake's worst price ($0.40/MTok) = 200 micros.
      micros: 200,
      currency: 'USD',
      budgetMicros: null,
    });
    expect(r!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r!.periods.month.start).toBe('2026-11-22'); // 1 Azar 1405
    const [s] = store.settlements;
    expect(s).toMatchObject({ status: 'succeeded', provider: 'fake', errorCode: null });
    expect(s!.totalTokens).toBe(result.usage.totalTokens);
    expect(Number.isInteger(s!.micros)).toBe(true);
    expect(events.map((e) => e.status)).toEqual(['succeeded']);
    expect(JSON.stringify(events)).not.toContain('hello');
  });

  it('refuses with 503 AI_UNAVAILABLE when AI is off, recording nothing', async () => {
    const { gateway, store } = setup({ provider: createAiProvider(new NoneAiAdapter()) });
    const error = await refusal(gateway.run(ctx, hello));
    expect([error.getStatus(), error.code, error.details]).toEqual([
      503,
      'AI_UNAVAILABLE',
      { reason: 'disabled' },
    ]);
    expect(store.reservations).toEqual([]);
    expect(store.blocked).toEqual([]);
  });

  it('kill switch: a zero budget or a spent budget refuses every call (503 AI_BUDGET_EXHAUSTED)', async () => {
    const off = setup({ policy: policyOf({ AI_BUDGET_MONTHLY_MICROS: '0' }) });
    const error = await refusal(off.gateway.run(ctx, hello));
    expect([error.getStatus(), error.code]).toEqual([503, 'AI_BUDGET_EXHAUSTED']);
    expect(error.details).toMatchObject({ resetsAt: '2027-01-01T00:00:00.000Z' });
    expect(off.store.blocked.map((b) => b.status)).toEqual(['blocked_budget']);
    expect(off.store.reservations).toEqual([]);

    const spent = setup({ policy: policyOf({ AI_BUDGET_MONTHLY_MICROS: '1000' }) });
    spent.store.spent = 1000;
    expect((await refusal(spent.gateway.run(ctx, hello))).code).toBe('AI_BUDGET_EXHAUSTED');
  });

  it('rate limit: 429 AI_RATE_LIMITED with retryAfterSeconds once the minute is used', async () => {
    const { gateway, store } = setup({ policy: policyOf({ AI_RATE_LIMIT_PER_MINUTE: '2' }) });
    await gateway.run(ctx, hello);
    await gateway.run(ctx, hello);
    const error = await refusal(gateway.run(ctx, hello));
    expect([error.getStatus(), error.code]).toEqual([429, 'AI_RATE_LIMITED']);
    expect(error.details).toEqual({ retryAfterSeconds: 60 });
    expect(store.blocked.map((b) => b.status)).toEqual(['blocked_rate']);
    expect(store.reservations).toHaveLength(2);
  });

  it('fails closed when the rate-limit store cannot answer (503, nothing reserved)', async () => {
    const down: RateLimitStore = {
      hit: () => Promise.reject(new RateLimitStoreUnavailableError('not_connected')),
    };
    const { gateway, store } = setup({ rateLimit: down });
    const error = await refusal(gateway.run(ctx, hello));
    expect([error.getStatus(), error.code]).toEqual([503, 'AI_UNAVAILABLE']);
    expect(error.details).toMatchObject({ reason: 'rate_limiter_unavailable' });
    expect(store.reservations).toEqual([]);
  });

  it('quota: 429 AI_QUOTA_EXCEEDED naming the limit, retry after the local period ends', async () => {
    const { gateway, store } = setup();
    store.outcome = { ok: false, refusal: 'quota', limit: 'daily_requests' };
    const daily = await refusal(gateway.run(ctx, hello));
    expect([daily.getStatus(), daily.code]).toEqual([429, 'AI_QUOTA_EXCEEDED']);
    // Tehran midnight after 3 Dec = 20:30 UTC; 10:00 → 10.5 hours.
    expect(daily.details).toEqual({
      limit: 'daily_requests',
      resetsAt: '2026-12-03T20:30:00.000Z',
      retryAfterSeconds: 37_800,
    });
    store.outcome = { ok: false, refusal: 'quota', limit: 'monthly_tokens' };
    const monthly = await refusal(gateway.run(ctx, hello));
    // End of Azar 1405 (30 days from 22 Nov) → local midnight 22 Dec.
    expect(monthly.details).toMatchObject({
      limit: 'monthly_tokens',
      resetsAt: '2026-12-21T20:30:00.000Z',
    });
    expect(store.blocked.map((b) => b.status)).toEqual(['blocked_quota', 'blocked_quota']);
    expect(store.settlements).toEqual([]);
  });

  it('a reused request id is a 409, a budget refusal at reservation a 503', async () => {
    const { gateway, store } = setup();
    store.outcome = { ok: false, refusal: 'duplicate' };
    const dup = await refusal(
      gateway.run({ ...ctx, requestId: '0190a0b0-0000-7000-8000-000000000009' }, hello),
    );
    expect([dup.getStatus(), dup.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    store.outcome = { ok: false, refusal: 'budget' };
    expect((await refusal(gateway.run(ctx, hello))).code).toBe('AI_BUDGET_EXHAUSTED');
  });

  it('a provider failure settles as failed (tokens and cost refunded) and maps to the envelope', async () => {
    const failing = createAiProvider(
      new FakeAiAdapter({
        replies: [new AiError('AI_PROVIDER_ERROR', { retryable: false })],
      }),
      { policy: { maxRetries: 0 } },
    );
    const { gateway, store, events } = setup({ provider: failing });
    const error = await refusal(gateway.run(ctx, hello));
    expect([error.getStatus(), error.code, error.details]).toEqual([
      503,
      'AI_UNAVAILABLE',
      { reason: 'AI_PROVIDER_ERROR' },
    ]);
    expect(store.settlements).toEqual([
      expect.objectContaining({
        status: 'failed',
        errorCode: 'AI_PROVIDER_ERROR',
        totalTokens: 0,
        micros: 0,
      }),
    ]);
    expect(events.map((e) => [e.status, e.code])).toEqual([['failed', 'AI_PROVIDER_ERROR']]);

    const blocked = createAiProvider(
      new FakeAiAdapter({ replies: [new AiError('AI_CONTENT_BLOCKED')] }),
    );
    const content = await refusal(setup({ provider: blocked }).gateway.run(ctx, hello));
    expect([content.getStatus(), content.code]).toEqual([422, 'AI_CONTENT_BLOCKED']);
  });

  it('rejects bad input before touching anything', async () => {
    const { gateway, store } = setup();
    await expect(gateway.run({ ...ctx, feature: 'nope' as never }, hello)).rejects.toThrow(
      RangeError,
    );
    await expect(gateway.run({ ...ctx, requestId: 'not-a-uuid' }, hello)).rejects.toThrow(
      RangeError,
    );
    await expect(gateway.run({ ...ctx, estimatedTokens: 0 }, hello)).rejects.toThrow(RangeError);
    expect(store.reservations).toEqual([]);
  });

  it('reports usage vs limits for today and this month, without cost', async () => {
    const { gateway } = setup({ policy: policyOf({ AI_QUOTA_DAILY_REQUESTS: '7' }) });
    const usage = await gateway.usage(ctx.userId);
    expect(usage).toEqual({
      enabled: true,
      timeZone: 'Asia/Tehran',
      calendar: 'solar_hijri',
      today: {
        start: '2026-12-03',
        end: '2026-12-03',
        resetsAt: '2026-12-03T20:30:00.000Z',
        requests: { used: 2, limit: 7 },
        tokens: { used: 30, limit: 100_000 },
      },
      month: {
        start: '2026-11-22',
        end: '2026-12-21',
        resetsAt: '2026-12-21T20:30:00.000Z',
        requests: { used: 5, limit: 1_000 },
        tokens: { used: 90, limit: 1_000_000 },
      },
      ratePerMinute: 10,
    });
    expect(JSON.stringify(usage)).not.toMatch(/cost|micro|price/i);
    expect(aiUsageSchema.parse(usage)).toEqual(usage);
    expectTypeOf<z.output<typeof aiUsageSchema>>().toEqualTypeOf<AiUsageResponse>();
  });
});

describe('AiGateway with the admin runtime overrides (ADR-0096)', () => {
  it('without overrides behaves exactly like the environment', async () => {
    const { gateway } = setup({ runtime: {} });
    const settings = await gateway.settings();
    expect(settings).toEqual({
      enabled: true,
      disabledByAdmin: false,
      model: 'fake-1',
      limits: policyOf().limits,
      ratePerMinute: 10,
      budgetMonthlyMicros: null,
    });
    expect(await gateway.available()).toBe(true);
  });

  it('provider switched off by an admin: 503 AI_UNAVAILABLE disabled_by_admin, nothing recorded', async () => {
    const { gateway, store, events } = setup({ runtime: { providerEnabled: false } });
    const error = await refusal(gateway.run(ctx, hello));
    expect([error.getStatus(), error.code, error.details]).toEqual([
      503,
      'AI_UNAVAILABLE',
      { reason: 'disabled_by_admin' },
    ]);
    expect(store.reservations).toEqual([]);
    expect(store.blocked).toEqual([]);
    expect(events).toEqual([]);
    expect(await gateway.available()).toBe(false);
    expect((await gateway.usage(ctx.userId)).enabled).toBe(false);
  });

  it('switching the admin switch on never enables the none provider', async () => {
    const { gateway } = setup({
      provider: createAiProvider(new NoneAiAdapter()),
      runtime: { providerEnabled: true, model: 'fake-1' },
    });
    expect(await gateway.available()).toBe(false);
    expect((await gateway.settings()).model).toBeNull();
    expect((await refusal(gateway.run(ctx, hello))).details).toEqual({ reason: 'disabled' });
  });

  it('a selected model among the configured options is used for the call and the ledger', async () => {
    const { gateway, store } = setup({
      runtime: { model: 'fake-2' },
      modelOptions: ['fake-1', 'fake-2'],
    });
    const result = await gateway.run(ctx, hello);
    expect(result.model).toBe('fake-2');
    expect(store.reservations[0]).toMatchObject({ model: 'fake-2' });
    expect(store.settlements[0]).toMatchObject({ model: 'fake-2' });
  });

  it('a stored model that is no longer configured is ignored (the environment model applies)', async () => {
    const { gateway, store } = setup({
      runtime: { model: 'gone-model' },
      modelOptions: ['fake-1'],
    });
    expect((await gateway.run(ctx, hello)).model).toBe('fake-1');
    expect(store.reservations[0]).toMatchObject({ model: 'fake-1' });
  });

  it('global limit overrides reach the reservation; a plan monthly limit still wins', async () => {
    const store = new FakeStore();
    const gateway = new AiGateway({
      provider: createAiProvider(new FakeAiAdapter()),
      store: store as unknown as AiUsageStore,
      rateLimit: new MemoryRateLimitStore(() => NOW.getTime()),
      policy: policyOf(),
      sink: { record: () => undefined },
      now: () => NOW,
      planLimits: async () => ({ monthlyRequests: 7, monthlyTokens: null }),
      runtime: {
        read: async () => ({
          ...NO_AI_OVERRIDES,
          dailyRequests: 3,
          dailyTokens: 4_000,
          monthlyRequests: 99,
          monthlyTokens: 55_555,
        }),
      },
    });
    await gateway.run(ctx, hello);
    expect(store.reservations[0]!.limits).toEqual({
      dailyRequests: 3,
      dailyTokens: 4_000,
      monthlyRequests: 7,
      monthlyTokens: 55_555,
    });
    const usage = await gateway.usage(ctx.userId);
    expect([usage.today.requests.limit, usage.month.tokens.limit]).toEqual([3, 55_555]);
  });

  it('rate and budget overrides apply on the next call without a restart', async () => {
    let overrides: AiRuntimeOverrides = { ...NO_AI_OVERRIDES, ratePerMinute: 1 };
    const store = new FakeStore();
    const gateway = new AiGateway({
      provider: createAiProvider(new FakeAiAdapter()),
      store: store as unknown as AiUsageStore,
      rateLimit: new MemoryRateLimitStore(() => NOW.getTime()),
      policy: policyOf(),
      sink: { record: () => undefined },
      now: () => NOW,
      runtime: { read: async () => overrides },
    });
    await gateway.run(ctx, hello);
    expect((await refusal(gateway.run(ctx, hello))).code).toBe('AI_RATE_LIMITED');
    overrides = { ...NO_AI_OVERRIDES, budgetMonthlyMicros: 0 };
    expect((await refusal(gateway.run(ctx, hello))).code).toBe('AI_BUDGET_EXHAUSTED');
    overrides = NO_AI_OVERRIDES;
    await expect(gateway.run(ctx, hello)).resolves.toMatchObject({ model: 'fake-1' });
  });

  it('effectiveAiSettings and overridesOf are pure mappings', () => {
    expect(overridesOf(null)).toBe(NO_AI_OVERRIDES);
    expect(
      overridesOf({
        providerEnabled: false,
        model: 'm',
        quotaDailyRequests: 1,
        quotaDailyTokens: 2,
        quotaMonthlyRequests: 3,
        quotaMonthlyTokens: 4,
        ratePerMinute: 5,
        budgetMonthlyMicros: 6n,
      }),
    ).toEqual({
      providerEnabled: false,
      model: 'm',
      dailyRequests: 1,
      dailyTokens: 2,
      monthlyRequests: 3,
      monthlyTokens: 4,
      ratePerMinute: 5,
      budgetMonthlyMicros: 6,
    });
    const env = policyOf({ AI_BUDGET_MONTHLY_MICROS: '500' });
    expect(
      effectiveAiSettings({ enabled: true, model: 'fake-1' }, env, ['fake-1'], {
        ...NO_AI_OVERRIDES,
        budgetMonthlyMicros: 0,
      }).budgetMonthlyMicros,
    ).toBe(0);
    expect(
      effectiveAiSettings({ enabled: true, model: 'fake-1' }, env, ['fake-1'], NO_AI_OVERRIDES)
        .budgetMonthlyMicros,
    ).toBe(500);
  });
});
