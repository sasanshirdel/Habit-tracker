import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { AiError, fakeCoachReply, type AiProvider, type AiUsagePolicy } from '@habit/ai';
import type {
  AiContextPreview,
  AiConversationDetail,
  AiConversationSummary,
  AiMessageExchange,
  AiSettings,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AiGateway, type AiGatewayDeps } from '../src/modules/ai/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P7-03, ADR-0063): the AI coach on real PostgreSQL + Redis inside the whole
// API — opt-in and consent, source toggles and the context preview (journal only with opt-in),
// conversation CRUD and isolation, messages through AiGateway (usage ledger linked, quota and the
// budget kill switch propagate), caps, the export and the account cascade. The fake provider runs
// in-process: no network, nothing is spent.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const JOURNAL_SECRET = 'JOURNAL-SECRET my private diary line';
const DAILY_REQUESTS = 6;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

describe('AI coach (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gatewayDeps: { policy: AiUsagePolicy; provider: AiProvider };
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `ai-coach.${label}.${Date.now()}.${++seq}@example.test`;
    const post = (path: string) =>
      http().post(`/api/v1${path}`).set('X-Forwarded-For', freshIp()).set('Origin', ORIGIN);
    await post('/auth/register')
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, email, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  const as = (who: Signed, method: Method, path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const settings = async (who: Signed) =>
    (await as(who, 'get', '/ai/settings').expect(200)).body as AiSettings;
  const enable = async (who: Signed, sources: Record<string, boolean> = {}) =>
    (
      await as(who, 'put', '/ai/settings')
        .send({ enabled: true, consent: true, sources })
        .expect(200)
    ).body as AiSettings;
  const preview = async (who: Signed) =>
    (await as(who, 'get', '/ai/context-preview').expect(200)).body as AiContextPreview;
  const startConversation = async (who: Signed, body: Record<string, unknown> = {}) =>
    (await as(who, 'post', '/ai/conversations').send(body).expect(201))
      .body as AiConversationSummary;
  const send = (who: Signed, id: string, content: string, requestId?: string) =>
    as(who, 'post', `/ai/conversations/${id}/messages`).send({
      content,
      ...(requestId ? { requestId } : {}),
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}ai-coach`;
    process.env.TRUST_PROXY = '1';
    process.env.AI_PROVIDER = 'fake';
    process.env.AI_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.AI_QUOTA_DAILY_REQUESTS = String(DAILY_REQUESTS);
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
    // The gateway's dependencies, to flip the budget kill switch for one test (same process).
    gatewayDeps = (app.get(AiGateway) as unknown as { deps: AiGatewayDeps }).deps as {
      policy: AiUsagePolicy;
      provider: AiProvider;
    };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_RATE_LIMIT_PER_MINUTE;
    delete process.env.AI_QUOTA_DAILY_REQUESTS;
  });

  describe('settings and consent', () => {
    it('requires a session', async () => {
      await http().get('/api/v1/ai/settings').expect(401);
      await http().get('/api/v1/ai/context-preview').expect(401);
      await http().get('/api/v1/ai/conversations').expect(401);
    });

    it('is off by default with journal and mood off; turning on needs consent', async () => {
      const me = await signedUp('consent');
      expect(await settings(me)).toEqual({
        enabled: false,
        consentedAt: null,
        sources: {
          habits: true,
          tasksGoals: true,
          focus: true,
          insights: true,
          mood: false,
          journal: false,
        },
        conversationCount: 0,
        available: true,
      });
      const refused = await as(me, 'put', '/ai/settings').send({ enabled: true }).expect(400);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');
      const on = await enable(me);
      expect(on.enabled).toBe(true);
      expect(Date.parse(on.consentedAt!)).toBeGreaterThan(Date.now() - 60_000);
      const off = (await as(me, 'put', '/ai/settings').send({ enabled: false }).expect(200))
        .body as AiSettings;
      expect(off.enabled).toBe(false);
      expect(off.consentedAt).toBe(on.consentedAt); // kept after opting out
      // The CHECK keeps an enabled row without consent impossible.
      await expect(
        db.$executeRaw`UPDATE ai_settings SET consented_at = NULL, enabled = true WHERE user_id = ${me.id}::uuid`,
      ).rejects.toThrow(/ai_settings_consent_check/);
    });

    it('refuses coach calls while off with 403 AI_DISABLED, but history stays readable', async () => {
      const me = await signedUp('disabled');
      const res = await as(me, 'post', '/ai/conversations').send({}).expect(403);
      expect(res.body.error).toMatchObject({
        code: 'AI_DISABLED',
        details: { reason: 'ai_disabled' },
      });
      await enable(me);
      const convo = await startConversation(me);
      await as(me, 'put', '/ai/settings').send({ enabled: false }).expect(200);
      const blocked = await send(me, convo.id, 'hello').expect(403);
      expect(blocked.body.error.code).toBe('AI_DISABLED');
      expect(await db.aiUsageEvent.count({ where: { userId: me.id } })).toBe(0);
      await as(me, 'get', `/ai/conversations/${convo.id}`).expect(200);
      expect((await as(me, 'get', '/ai/conversations').expect(200)).body.items).toHaveLength(1);
    });
  });

  describe('context preview ("what the coach sees")', () => {
    it('follows the toggles: journal text only when enabled, never the e-mail', async () => {
      const me = await signedUp('preview');
      await as(me, 'post', '/habits')
        .send({ name: 'Read with mail@example.com', type: 'binary', schedule: { kind: 'daily' } })
        .expect(201);
      await as(me, 'post', '/tasks').send({ title: 'Book dentist' }).expect(201);
      await as(me, 'post', '/journal/entries')
        .send({ entryDate: new Date().toISOString().slice(0, 10), body: JOURNAL_SECRET })
        .expect(201);
      const today = new Date().toISOString().slice(0, 10);
      await db.moodRecord.create({
        data: { userId: me.id, recordedAt: new Date(), localDate: new Date(today), mood: 4 },
      });

      const before = await preview(me);
      expect(before.enabled).toBe(false);
      expect(before.sections.map((s) => s.source)).toEqual([
        'habits',
        'tasksGoals',
        'focus',
        'insights',
      ]);
      expect(before.text).toContain('Read with [email]');
      expect(before.text).toContain('Book dentist');
      expect(before.text).not.toContain('JOURNAL-SECRET');
      expect(before.text).not.toContain('mood 4');
      expect(before.text).not.toContain(me.email);
      expect(before.estimatedTokens).toBeLessThanOrEqual(before.budgetTokens);

      await enable(me, { journal: true, mood: true, habits: false });
      const after = await preview(me);
      expect(after.sections.map((s) => s.source)).toEqual([
        'tasksGoals',
        'focus',
        'insights',
        'mood',
        'journal',
      ]);
      expect(after.text).toContain(JOURNAL_SECRET);
      expect(after.text).toContain('mood 4');
      expect(after.text).not.toContain('Read with');
    });

    it('never shows another user’s data', async () => {
      const a = await signedUp('iso-a');
      const b = await signedUp('iso-b');
      await as(a, 'post', '/tasks').send({ title: 'Only-A task' }).expect(201);
      const seen = await preview(b);
      expect(seen.text).not.toContain('Only-A');
    });
  });

  describe('conversations and messages', () => {
    it('sends through the gateway, stores both messages and links the usage event', async () => {
      const me = await signedUp('send');
      await enable(me, { journal: false });
      await as(me, 'post', '/tasks').send({ title: 'Plan week' }).expect(201);
      const convo = await startConversation(me, { title: 'Weekly check' });
      expect(convo).toMatchObject({ title: 'Weekly check', locale: 'en', messageCount: 0 });

      const res = await send(me, convo.id, 'How am I doing?').expect(201);
      const exchange = res.body as AiMessageExchange;
      expect(exchange.userMessage).toMatchObject({ role: 'user', content: 'How am I doing?' });
      expect(exchange.assistantMessage).toMatchObject({
        role: 'assistant',
        content: fakeCoachReply(15, ['habits', 'tasksGoals', 'focus', 'insights']),
        promptKey: 'coach.system.en',
        promptVersion: 1,
      });
      expect(exchange.conversation.messageCount).toBe(2);

      const events = await db.aiUsageEvent.findMany({ where: { userId: me.id } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        feature: 'coach_chat',
        status: 'succeeded',
        promptKey: 'coach.system.en',
        promptVersion: 1,
      });
      const stored = await db.aiMessage.findMany({
        where: { conversationId: convo.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(stored.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(stored[1]!.usageEventId).toBe(events[0]!.id);
      expect(stored.every((m) => m.userId === me.id)).toBe(true);

      // A second turn sends the history; the detail lists all four, oldest first.
      await send(me, convo.id, 'And tomorrow?').expect(201);
      const detail = (await as(me, 'get', `/ai/conversations/${convo.id}`).expect(200))
        .body as AiConversationDetail;
      expect(detail.messages.map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);

      // The same idempotency id twice is refused, never charged twice.
      const id = '0195f3a0-0000-7000-8000-00000000c0a1';
      await send(me, convo.id, 'once', id).expect(201);
      const again = await send(me, convo.id, 'once', id).expect(409);
      expect(again.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('uses the Persian prompt for a fa conversation', async () => {
      const me = await signedUp('fa');
      await enable(me);
      const convo = await startConversation(me, { locale: 'fa' });
      const res = await send(me, convo.id, 'سلام').expect(201);
      expect(res.body.assistantMessage.promptKey).toBe('coach.system.fa');
    });

    it('isolates conversations between users (404 like a missing one)', async () => {
      const a = await signedUp('crud-a');
      const b = await signedUp('crud-b');
      await enable(a);
      await enable(b);
      const convo = await startConversation(a);
      await as(b, 'get', `/ai/conversations/${convo.id}`).expect(404);
      await as(b, 'patch', `/ai/conversations/${convo.id}`).send({ title: 'x' }).expect(404);
      await as(b, 'delete', `/ai/conversations/${convo.id}`).expect(404);
      await send(b, convo.id, 'hi').expect(404);
      expect((await as(b, 'get', '/ai/conversations').expect(200)).body.items).toEqual([]);
      // Rename, archive, delete (hard).
      const renamed = await as(a, 'patch', `/ai/conversations/${convo.id}`)
        .send({ title: 'Renamed', archived: true })
        .expect(200);
      expect(renamed.body).toMatchObject({ title: 'Renamed', archived: true });
      await send(a, convo.id, 'hi').expect(201);
      await as(a, 'delete', `/ai/conversations/${convo.id}`).expect(204);
      expect(await db.aiConversation.count({ where: { id: convo.id } })).toBe(0);
      expect(await db.aiMessage.count({ where: { conversationId: convo.id } })).toBe(0);
      await as(a, 'get', `/ai/conversations/${convo.id}`).expect(404);
    });

    it('caps conversations per user and messages per conversation', async () => {
      const me = await signedUp('caps');
      await enable(me);
      await db.aiConversation.createMany({
        data: Array.from({ length: 200 }, () => ({ userId: me.id, locale: 'en' as const })),
      });
      const full = await as(me, 'post', '/ai/conversations').send({}).expect(409);
      expect(full.body.error.details).toEqual({ reason: 'conversation_limit', limit: 200 });
      const one = await db.aiConversation.findFirstOrThrow({ where: { userId: me.id } });
      await db.aiConversation.update({ where: { id: one.id }, data: { messageCount: 199 } });
      const res = await send(me, one.id, 'one more').expect(409);
      expect(res.body.error.details).toEqual({ reason: 'message_limit', limit: 200 });
      await db.$executeRaw`UPDATE ai_conversations SET message_count = 0 WHERE user_id = ${me.id}::uuid`;
    });

    it('propagates the quota (429 + Retry-After) without storing a message', async () => {
      const me = await signedUp('quota');
      await enable(me);
      const convo = await startConversation(me);
      for (let i = 0; i < DAILY_REQUESTS; i++) await send(me, convo.id, `q${i}`).expect(201);
      const res = await send(me, convo.id, 'one too many').expect(429);
      expect(res.body.error.code).toBe('AI_QUOTA_EXCEEDED');
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(await db.aiMessage.count({ where: { conversationId: convo.id } })).toBe(
        DAILY_REQUESTS * 2,
      );
    });

    it('propagates the budget kill switch and provider failures (503)', async () => {
      const me = await signedUp('kill');
      await enable(me);
      const convo = await startConversation(me);
      const policy = gatewayDeps.policy;
      gatewayDeps.policy = { ...policy, budgetMonthlyMicros: 0 };
      try {
        const res = await send(me, convo.id, 'hello').expect(503);
        expect(res.body.error.code).toBe('AI_BUDGET_EXHAUSTED');
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      } finally {
        gatewayDeps.policy = policy;
      }
      const provider = gatewayDeps.provider;
      gatewayDeps.provider = {
        ...provider,
        name: provider.name,
        enabled: true,
        model: provider.model,
        chat: () => Promise.reject(new AiError('AI_TIMEOUT')),
      } as AiProvider;
      try {
        const res = await send(me, convo.id, 'hello').expect(503);
        expect(res.body.error).toMatchObject({
          code: 'AI_UNAVAILABLE',
          details: { reason: 'AI_TIMEOUT' },
        });
      } finally {
        gatewayDeps.provider = provider;
      }
      expect(await db.aiMessage.count({ where: { conversationId: convo.id } })).toBe(0);
    });
  });

  describe('history deletion, export and account cascade', () => {
    it('deletes all history (DELETE and turning off with deleteHistory)', async () => {
      const me = await signedUp('delete-all');
      await enable(me);
      await startConversation(me);
      await startConversation(me);
      const res = await as(me, 'delete', '/ai/conversations').expect(200);
      expect(res.body).toEqual({ deleted: 2 });
      const convo = await startConversation(me);
      await send(me, convo.id, 'hi').expect(201);
      const off = (
        await as(me, 'put', '/ai/settings')
          .send({ enabled: false, deleteHistory: true })
          .expect(200)
      ).body as AiSettings;
      expect(off).toMatchObject({ enabled: false, conversationCount: 0 });
      expect(await db.aiMessage.count({ where: { userId: me.id } })).toBe(0);
      // Usage records stay (they are the ledger), unlinked from the deleted messages.
      expect(await db.aiUsageEvent.count({ where: { userId: me.id } })).toBe(1);
    });

    it('exports settings, conversations and messages; the account cascade removes them', async () => {
      const me = await signedUp('export');
      await enable(me, { journal: true });
      const convo = await startConversation(me, { title: 'Export me' });
      await send(me, convo.id, 'export this').expect(201);
      const res = await as(me, 'post', '/account/export').send().expect(200);
      const doc = res.body as { sections: { ai: unknown } };
      const ai = doc.sections.ai as {
        settings: { enabled: boolean; sources: { journal: boolean } };
        conversations: { title: string; messages: { role: string; content: string }[] }[];
        usageEvents: unknown[];
      };
      expect(ai.settings).toMatchObject({ enabled: true, sources: { journal: true } });
      expect(ai.conversations).toHaveLength(1);
      expect(ai.conversations[0]).toMatchObject({ title: 'Export me' });
      expect(ai.conversations[0]!.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(ai.usageEvents).toHaveLength(1);

      await db.user.delete({ where: { id: me.id } });
      expect(await db.aiSettings.count({ where: { userId: me.id } })).toBe(0);
      expect(await db.aiConversation.count({ where: { userId: me.id } })).toBe(0);
      expect(await db.aiMessage.count({ where: { userId: me.id } })).toBe(0);
    });

    it('seeds active coach prompts for en and fa', async () => {
      const rows = await db.aiPromptVersion.findMany({
        where: { key: { in: ['coach.system.en', 'coach.system.fa'] }, active: true },
        orderBy: { key: 'asc' },
      });
      expect(rows.map((r) => r.key)).toEqual(['coach.system.en', 'coach.system.fa']);
      for (const row of rows) {
        expect(row.template).toContain('{{today}}');
        expect(row.template).toContain('<user-data source="...">');
      }
    });
  });
});
