import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AiError, aiUsageEnvSchema, resolveAiUsagePolicy, type AiProvider } from '@habit/ai';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { Env } from '../src/config/env.js';
import { ApiException } from '../src/common/errors/api-exception.js';
import {
  AI_PROVIDER,
  AI_RATE_LIMIT_STORE,
  AiGateway,
  AiUsageStore,
  aiUsageSchema,
  type AiUsageEvent,
} from '../src/modules/ai/index.js';
import { RedisConnection } from '../src/queue/index.js';
import { RedisRateLimitStore, type RateLimitStore } from '../src/rate-limit/index.js';
import { awaitAppReady, waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P7-02, ADR-0062): AiGateway on real PostgreSQL + Redis inside the whole API —
// the usage ledger, atomic quota reservations under concurrency, reconciliation and refunds, the
// budget kill switch, the per-user rate limit shared by two gateway instances through Redis,
// fail-closed when Redis is down, cross-user isolation, `GET /ai/usage`, the export and the
// account cascade. The fake provider runs in-process: no network, nothing is spent.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const PRIVATE = 'PRIVATE-PROMPT-my dentist appointment and my diary';

describe('AI usage, quotas, rate limits and cost (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let store: AiUsageStore;
  let provider: AiProvider;
  let sharedRateLimit: RateLimitStore;
  const extraConnections: RedisConnection[] = [];
  const sinkEvents: AiUsageEvent[] = [];
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  interface Who {
    cookie: string;
    csrf: string;
    userId: string;
  }

  async function signedIn(timezone = 'Asia/Tehran'): Promise<Who> {
    const email = `ai-usage.${Date.now()}.${++seq}@example.test`;
    const post = (path: string) =>
      http().post(`/api/v1${path}`).set('X-Forwarded-For', freshIp()).set('Origin', ORIGIN);
    await post('/auth/register')
      .send({ email, password: PASSWORD, locale: 'en', timezone })
      .expect(202);
    const res = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const user = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { cookie, csrf: res.body.csrfToken as string, userId: user.id };
  }

  /** A gateway with its own policy (env-shaped settings), as another process would build it. */
  function gateway(raw: Record<string, string>, rateLimit: RateLimitStore = sharedRateLimit) {
    const policy = resolveAiUsagePolicy(
      aiUsageEnvSchema.parse({ AI_RATE_LIMIT_PER_MINUTE: '1000', ...raw }),
    );
    return new AiGateway({
      provider,
      store,
      rateLimit,
      policy,
      sink: { record: (e) => sinkEvents.push(e) },
    });
  }

  /** A second process's rate-limit store: its own Redis connection, same Redis and prefix. */
  async function otherProcessStore(url = redisUrl): Promise<RedisRateLimitStore> {
    const values: Record<string, string> = {
      REDIS_URL: url,
      RATE_LIMIT_PREFIX: `${keyPrefix}ai-usage`,
    };
    const config = { get: (name: string) => values[name] } as unknown as ConfigService<Env, true>;
    const connection = new RedisConnection(config);
    extraConnections.push(connection);
    if (url === redisUrl) {
      await waitForRedisReady(connection);
    }
    return new RedisRateLimitStore(connection, config);
  }

  const chat = (p: AiProvider) => p.chat([{ role: 'user', content: PRIVATE }]);

  async function refusal(promise: Promise<unknown>): Promise<ApiException> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ApiException) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  }

  const counters = (userId: string) =>
    db.aiUsageCounter.findMany({
      where: { userId },
      orderBy: { period: 'asc' },
      select: { period: true, requests: true, tokens: true },
    });
  const ledger = (userId: string) =>
    db.aiUsageEvent.findMany({ where: { userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const budget = async (currency: string) => {
    const rows = await db.aiBudgetCounter.findMany({ where: { currency } });
    return rows.reduce((sum, r) => sum + Number(r.costMicros), 0);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}ai-usage`;
    process.env.TRUST_PROXY = '1';
    process.env.AI_PROVIDER = 'fake';
    process.env.AI_QUOTA_DAILY_REQUESTS = '40';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const logger = new JsonLogger({
      service: 'api',
      level: 'warn',
      format: 'json',
      includeErrorMessages: false,
      write: () => undefined,
    });
    app = await createApp(AppModule, { logger });
    await app.init();
    await awaitAppReady(app);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    store = app.get(AiUsageStore);
    provider = app.get<AiProvider>(AI_PROVIDER);
    sharedRateLimit = app.get<RateLimitStore>(AI_RATE_LIMIT_STORE);
  }, 60_000);

  afterAll(async () => {
    for (const connection of extraConnections) await connection.onApplicationShutdown();
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_QUOTA_DAILY_REQUESTS;
  });

  describe('GET /ai/usage', () => {
    it('requires a session', async () => {
      await http().get('/api/v1/ai/usage').expect(401);
    });

    it('starts at zero, in the user time zone and calendar, with the configured limits', async () => {
      const who = await signedIn();
      const res = await http().get('/api/v1/ai/usage').set('Cookie', who.cookie).expect(200);
      expect(aiUsageSchema.parse(res.body)).toEqual(res.body);
      const prefs = await db.userPreference.findUnique({ where: { userId: who.userId } });
      expect(res.body).toMatchObject({
        enabled: true,
        timeZone: 'Asia/Tehran',
        calendar: prefs?.calendar ?? 'gregorian',
        today: { requests: { used: 0, limit: 40 }, tokens: { used: 0, limit: 100_000 } },
        month: { requests: { used: 0, limit: 1_000 }, tokens: { used: 0, limit: 1_000_000 } },
        ratePerMinute: 10,
      });
      expect(res.text).not.toMatch(/cost|micro|price/i);
    });
  });

  describe('reserve → call → settle', () => {
    it('reconciles the reservation with the actual tokens and records metadata and cost', async () => {
      const who = await signedIn();
      const spentBefore = await budget('XTA');
      const g = gateway({ AI_COST_CURRENCY: 'XTA' });
      const result = await g.run(
        {
          userId: who.userId,
          feature: 'coach_chat',
          prompt: { key: 'coach.chat', version: 2 },
          estimatedTokens: 1_000,
        },
        chat,
      );
      const actual = result.usage.totalTokens;
      expect(actual).toBeGreaterThan(0);
      expect(actual).toBeLessThan(1_000);
      expect(await counters(who.userId)).toEqual([
        { period: 'day', requests: 1, tokens: actual },
        { period: 'month', requests: 1, tokens: actual },
      ]);
      const [row] = await ledger(who.userId);
      expect(row).toMatchObject({
        feature: 'coach_chat',
        provider: 'fake',
        model: 'fake-1',
        promptKey: 'coach.chat',
        promptVersion: 2,
        status: 'succeeded',
        errorCode: null,
        reservedTokens: 1_000,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        totalTokens: actual,
        currency: 'XTA',
      });
      expect(row!.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(row!.completedAt).not.toBeNull();
      expect(Number(row!.costMicros)).toBeGreaterThan(0);
      // The budget moved by the settled cost, not by the (larger) reservation.
      expect((await budget('XTA')) - spentBefore).toBe(Number(row!.costMicros));
      // The ledger holds no content.
      expect(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(
        'PRIVATE',
      );
      const usage = await http().get('/api/v1/ai/usage').set('Cookie', who.cookie).expect(200);
      expect(usage.body.today.requests.used).toBe(1);
      expect(usage.body.today.tokens.used).toBe(actual);
    });

    it('a failed call keeps the request counted but refunds its tokens and cost', async () => {
      const who = await signedIn();
      const g = gateway({ AI_COST_CURRENCY: 'XTB' });
      const error = await refusal(
        g.run({ userId: who.userId, feature: 'weekly_plan', estimatedTokens: 700 }, async () => {
          throw new AiError('AI_TIMEOUT');
        }),
      );
      expect([error.getStatus(), error.code, error.details]).toEqual([
        503,
        'AI_UNAVAILABLE',
        { reason: 'AI_TIMEOUT' },
      ]);
      expect(await counters(who.userId)).toEqual([
        { period: 'day', requests: 1, tokens: 0 },
        { period: 'month', requests: 1, tokens: 0 },
      ]);
      const [row] = await ledger(who.userId);
      expect(row).toMatchObject({
        status: 'failed',
        errorCode: 'AI_TIMEOUT',
        totalTokens: 0,
        costMicros: 0n,
      });
      expect(row!.latencyMs).toBeGreaterThanOrEqual(0);
      expect(await budget('XTB')).toBe(0);
    });

    it('a reused request id is refused (409) and counted once', async () => {
      const who = await signedIn();
      const g = gateway({});
      const requestId = '0190a0b0-1111-7000-8000-00000000abcd';
      await g.run({ userId: who.userId, feature: 'coach_chat', requestId }, chat);
      const dup = await refusal(
        g.run({ userId: who.userId, feature: 'coach_chat', requestId }, chat),
      );
      expect([dup.getStatus(), dup.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
      expect((await counters(who.userId)).map((c) => c.requests)).toEqual([1, 1]);
      expect(await ledger(who.userId)).toHaveLength(1);
    });
  });

  describe('quotas under concurrency', () => {
    it('parallel requests never pass the daily request limit', async () => {
      const who = await signedIn();
      const g = gateway({ AI_QUOTA_DAILY_REQUESTS: '5' });
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () =>
          g.run({ userId: who.userId, feature: 'coach_chat' }, chat),
        ),
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.flatMap((r) =>
        r.status === 'rejected' ? [r.reason as ApiException] : [],
      );
      expect(ok).toHaveLength(5);
      expect(refused).toHaveLength(7);
      for (const e of refused) {
        expect([e.getStatus(), e.code]).toEqual([429, 'AI_QUOTA_EXCEEDED']);
        expect(e.details).toMatchObject({ limit: 'daily_requests' });
        expect((e.details as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
      }
      expect((await counters(who.userId)).map((c) => c.requests)).toEqual([5, 5]);
      const statuses = (await ledger(who.userId)).map((r) => r.status);
      expect(statuses.filter((s) => s === 'succeeded')).toHaveLength(5);
      expect(statuses.filter((s) => s === 'blocked_quota')).toHaveLength(7);
    });

    it('parallel reservations never pass the token limit while calls are in flight', async () => {
      const who = await signedIn();
      const g = gateway({ AI_QUOTA_DAILY_TOKENS: '3000' });
      let inFlight = 0;
      let refusedCount = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const runs = Array.from({ length: 8 }, () =>
        g
          .run(
            { userId: who.userId, feature: 'goal_breakdown', estimatedTokens: 1_000 },
            async (p) => {
              inFlight += 1;
              await gate;
              return chat(p);
            },
          )
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => {
              refusedCount += 1;
              return { ok: false as const, error: error as ApiException };
            },
          ),
      );
      for (let i = 0; i < 400 && inFlight + refusedCount < 8; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // Exactly three 1,000-token reservations fit in 3,000 while all are held.
      expect([inFlight, refusedCount]).toEqual([3, 5]);
      const held = await counters(who.userId);
      expect(held.map((c) => c.tokens)).toEqual([3_000, 3_000]);
      release();
      const results = await Promise.all(runs);
      expect(results.filter((r) => r.ok)).toHaveLength(3);
      const refused = results.flatMap((r) => (r.ok ? [] : [r.error]));
      expect(refused.every((e) => e.code === 'AI_QUOTA_EXCEEDED')).toBe(true);
      expect(refused[0]!.details).toMatchObject({ limit: 'daily_tokens' });
      // Settled: the counters now hold the actual tokens of the three calls.
      const rows = (await ledger(who.userId)).filter((r) => r.status === 'succeeded');
      const actual = rows.reduce((n, r) => n + r.totalTokens, 0);
      expect((await counters(who.userId)).map((c) => c.tokens)).toEqual([actual, actual]);
    });

    it('limits are per user: one user at the limit does not affect another', async () => {
      const a = await signedIn();
      const b = await signedIn();
      const g = gateway({ AI_QUOTA_DAILY_REQUESTS: '2' });
      await g.run({ userId: a.userId, feature: 'coach_chat' }, chat);
      await g.run({ userId: a.userId, feature: 'coach_chat' }, chat);
      expect((await refusal(g.run({ userId: a.userId, feature: 'coach_chat' }, chat))).code).toBe(
        'AI_QUOTA_EXCEEDED',
      );
      await g.run({ userId: b.userId, feature: 'coach_chat' }, chat);
      const usageB = await http().get('/api/v1/ai/usage').set('Cookie', b.cookie).expect(200);
      expect(usageB.body.today.requests.used).toBe(1);
      const usageA = await http().get('/api/v1/ai/usage').set('Cookie', a.cookie).expect(200);
      expect(usageA.body.today.requests.used).toBe(2);
    });
  });

  describe('budget kill switch', () => {
    it('a zero budget refuses every call with AI_BUDGET_EXHAUSTED and reserves nothing', async () => {
      const who = await signedIn();
      const error = await refusal(
        gateway({ AI_BUDGET_MONTHLY_MICROS: '0' }).run(
          { userId: who.userId, feature: 'coach_chat' },
          chat,
        ),
      );
      expect([error.getStatus(), error.code]).toEqual([503, 'AI_BUDGET_EXHAUSTED']);
      expect(await counters(who.userId)).toEqual([]);
      expect((await ledger(who.userId)).map((r) => [r.status, r.errorCode])).toEqual([
        ['blocked_budget', 'AI_BUDGET_EXHAUSTED'],
      ]);
    });

    it('a cap is enforced atomically at reservation and once it is spent', async () => {
      const who = await signedIn();
      // 2,000 reserved tokens at the fake's $0.40/MTok = 800 micros per reservation.
      const g = gateway({ AI_COST_CURRENCY: 'XTC', AI_BUDGET_MONTHLY_MICROS: '1000' });
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => g.run({ userId: who.userId, feature: 'coach_chat' }, chat)),
      );
      // Only one 800-micro reservation fits in 1,000 at a time.
      expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
      for (const r of results) {
        if (r.status === 'rejected')
          expect((r.reason as ApiException).code).toBe('AI_BUDGET_EXHAUSTED');
      }
      expect(await budget('XTC')).toBeLessThanOrEqual(1_000);
      // Spend the rest directly: the cheap pre-check now refuses before the rate limiter.
      await db.aiBudgetCounter.updateMany({
        where: { currency: 'XTC' },
        data: { costMicros: 1_000n },
      });
      const after = await refusal(g.run({ userId: who.userId, feature: 'coach_chat' }, chat));
      expect(after.code).toBe('AI_BUDGET_EXHAUSTED');
      expect(after.details).toMatchObject({
        resetsAt: expect.stringMatching(/-01T00:00:00\.000Z$/),
      });
    });
  });

  describe('rate limit (Redis, across processes)', () => {
    it('two gateway instances share one per-user window', async () => {
      const who = await signedIn();
      const a = gateway({ AI_RATE_LIMIT_PER_MINUTE: '3' });
      const b = gateway({ AI_RATE_LIMIT_PER_MINUTE: '3' }, await otherProcessStore());
      await a.run({ userId: who.userId, feature: 'coach_chat' }, chat);
      await b.run({ userId: who.userId, feature: 'coach_chat' }, chat);
      await a.run({ userId: who.userId, feature: 'coach_chat' }, chat);
      const error = await refusal(b.run({ userId: who.userId, feature: 'coach_chat' }, chat));
      expect([error.getStatus(), error.code]).toEqual([429, 'AI_RATE_LIMITED']);
      const wait = (error.details as { retryAfterSeconds: number }).retryAfterSeconds;
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(60);
      // Refused before the reservation: three requests counted, one blocked_rate row.
      expect((await counters(who.userId)).map((c) => c.requests)).toEqual([3, 3]);
      expect((await ledger(who.userId)).map((r) => r.status).sort()).toEqual([
        'blocked_rate',
        'succeeded',
        'succeeded',
        'succeeded',
      ]);
      // Another user has their own window.
      const other = await signedIn();
      await b.run({ userId: other.userId, feature: 'coach_chat' }, chat);
    });

    it('fails closed when Redis is unreachable: 503 AI_UNAVAILABLE, nothing reserved', async () => {
      const who = await signedIn();
      const down = gateway({}, await otherProcessStore('redis://127.0.0.1:1'));
      const error = await refusal(down.run({ userId: who.userId, feature: 'coach_chat' }, chat));
      expect([error.getStatus(), error.code]).toEqual([503, 'AI_UNAVAILABLE']);
      expect(error.details).toMatchObject({ reason: 'rate_limiter_unavailable' });
      expect(await counters(who.userId)).toEqual([]);
      expect(await ledger(who.userId)).toEqual([]);
    });
  });

  describe('privacy', () => {
    it('the export carries usage metadata only; the account cascade removes it', async () => {
      const who = await signedIn();
      const g = gateway({});
      await g.run({ userId: who.userId, feature: 'review_summary' }, chat);
      const res = await http()
        .post('/api/v1/account/export')
        .set('Cookie', who.cookie)
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', who.csrf)
        .send()
        .expect(200);
      const events = res.body.sections.ai.usageEvents as Record<string, unknown>[];
      expect(events).toHaveLength(1);
      expect(Object.keys(events[0]!).sort()).toEqual(
        [
          'completedAt',
          'createdAt',
          'currency',
          'errorCode',
          'estimatedCostMicros',
          'feature',
          'id',
          'inputTokens',
          'latencyMs',
          'model',
          'outputTokens',
          'promptKey',
          'promptVersion',
          'provider',
          'quotaDay',
          'requestId',
          'status',
          'totalTokens',
        ].sort(),
      );
      expect(events[0]).toMatchObject({ feature: 'review_summary', status: 'succeeded' });
      expect(res.text).not.toContain('PRIVATE');
      // Sink lines (the metrics/log hook) never carry content or a user id either.
      expect(JSON.stringify(sinkEvents)).not.toContain('PRIVATE');
      expect(JSON.stringify(sinkEvents)).not.toContain(who.userId);

      await db.user.delete({ where: { id: who.userId } });
      expect(await ledger(who.userId)).toEqual([]);
      expect(await counters(who.userId)).toEqual([]);
    });
  });
});
