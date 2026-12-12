import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { AiConversationSummary, AiMessageExchange, AiToolAction } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P7-04, ADR-0064): controlled AI tools on real PostgreSQL + Redis inside the
// whole API. The fake provider turns fixed test phrases into tool calls (no network, nothing is
// spent). Covers: proposals change nothing until confirmed; confirm runs exactly once (also when
// raced); reject; expiry; isolation (another user's action is 404, a model-supplied foreign id is
// refused); source toggles and the opt-in gate; the quota; re-validation at confirm; read tools;
// entities visible in the normal API; the export and the cascades.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAILY_REQUESTS = 12;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

describe('AI tools with confirmation (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `ai-tools.${label}.${Date.now()}.${++seq}@example.test`;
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
  const enable = (who: Signed, sources: Record<string, boolean> = {}) =>
    as(who, 'put', '/ai/settings').send({ enabled: true, consent: true, sources }).expect(200);
  const startConversation = async (who: Signed, body: Record<string, unknown> = {}) =>
    (await as(who, 'post', '/ai/conversations').send(body).expect(201))
      .body as AiConversationSummary;
  const ask = async (who: Signed, content: string, conversationId?: string) => {
    const id = conversationId ?? (await startConversation(who)).id;
    return (await as(who, 'post', `/ai/conversations/${id}/messages`).send({ content }).expect(201))
      .body as AiMessageExchange;
  };
  const confirm = (who: Signed, id: string) => as(who, 'post', `/ai/tool-actions/${id}/confirm`);
  const reject = (who: Signed, id: string) => as(who, 'post', `/ai/tool-actions/${id}/reject`);
  const ready = async (label: string, sources: Record<string, boolean> = {}) => {
    const me = await signedUp(label);
    await enable(me, sources);
    return me;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}ai-tools`;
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_RATE_LIMIT_PER_MINUTE;
    delete process.env.AI_QUOTA_DAILY_REQUESTS;
  });

  describe('proposals and confirmation', () => {
    it('a write is only a proposal; confirm runs it once, visible in the normal API', async () => {
      const me = await ready('confirm');
      const exchange = await ask(me, 'create task: Buy oat milk');
      expect(exchange.assistantMessage.content).toBe('I prepared 1 step(s) for you to review.');
      expect(exchange.refusedToolCalls).toEqual([]);
      expect(exchange.toolActions).toHaveLength(1);
      const [proposal] = exchange.toolActions as [AiToolAction];
      expect(proposal).toMatchObject({
        tool: 'create_task',
        risk: 'write',
        status: 'proposed',
        input: { title: 'Buy oat milk' },
        preview: { en: 'Create task “Buy oat milk”', fa: 'ساختن کار «Buy oat milk»' },
        result: null,
        messageId: exchange.assistantMessage.id,
        conversationId: exchange.conversation.id,
      });
      const ttl = Date.parse(proposal.expiresAt) - Date.parse(proposal.createdAt);
      expect(ttl).toBe(15 * 60_000);
      // Nothing changed yet.
      expect(await db.task.count({ where: { userId: me.id } })).toBe(0);
      const pending = await as(me, 'get', '/ai/tool-actions?status=proposed').expect(200);
      expect(pending.body.items.map((a: AiToolAction) => a.id)).toEqual([proposal.id]);

      const done = (await confirm(me, proposal.id).expect(200)).body as AiToolAction;
      expect(done).toMatchObject({ status: 'executed', errorCode: null });
      expect(done.result?.type).toBe('task');
      const task = await as(me, 'get', `/tasks/${done.result!.id}`).expect(200);
      expect(task.body.title).toBe('Buy oat milk');

      // A second confirm answers the same action and never runs it again.
      const again = (await confirm(me, proposal.id).expect(200)).body as AiToolAction;
      expect(again).toEqual(done);
      expect(await db.task.count({ where: { userId: me.id } })).toBe(1);
      // Rejecting after the confirm is refused.
      const late = await reject(me, proposal.id).expect(409);
      expect(late.body.error).toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'already_decided' },
      });
    });

    it('concurrent confirms execute exactly once', async () => {
      const me = await ready('race');
      const [proposal] = (await ask(me, 'create task: Only once')).toolActions as [AiToolAction];
      const answers = await Promise.all(
        Array.from({ length: 6 }, () => confirm(me, proposal.id).expect(200)),
      );
      expect(new Set(answers.map((r) => r.body.id))).toEqual(new Set([proposal.id]));
      const settled = (await as(me, 'get', '/ai/tool-actions').expect(200)).body.items[0];
      expect(settled.status).toBe('executed');
      expect(
        await db.task.count({ where: { userId: me.id, title: 'Only once', deletedAt: null } }),
      ).toBe(1);
    });

    it('reject changes nothing and blocks a later confirm', async () => {
      const me = await ready('reject');
      const [proposal] = (await ask(me, 'create habit: Stretch')).toolActions as [AiToolAction];
      const rejected = (await reject(me, proposal.id).expect(200)).body as AiToolAction;
      expect(rejected.status).toBe('rejected');
      expect(rejected.decidedAt).not.toBeNull();
      expect((await reject(me, proposal.id).expect(200)).body).toEqual(rejected);
      const refused = await confirm(me, proposal.id).expect(409);
      expect(refused.body.error.details).toEqual({ reason: 'rejected' });
      expect(await db.habit.count({ where: { userId: me.id } })).toBe(0);
    });

    it('expired proposals cannot be confirmed or rejected', async () => {
      const me = await ready('expiry');
      const [proposal] = (await ask(me, 'create task: Too late')).toolActions as [AiToolAction];
      await db.aiToolAction.update({
        where: { id: proposal.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const refused = await confirm(me, proposal.id).expect(409);
      expect(refused.body.error.details).toEqual({ reason: 'expired' });
      await reject(me, proposal.id).expect(409);
      const listed = await as(me, 'get', '/ai/tool-actions?status=expired').expect(200);
      expect(listed.body.items.map((a: AiToolAction) => a.id)).toEqual([proposal.id]);
      expect(await db.task.count({ where: { userId: me.id } })).toBe(0);
    });

    it('creates a habit, logs a yes/no check-in once, and plans a focus block', async () => {
      const me = await ready('writes');
      const [habitProposal] = (await ask(me, 'create habit: Walk')).toolActions as [AiToolAction];
      const habit = (await confirm(me, habitProposal.id).expect(200)).body as AiToolAction;
      expect(habit.result?.type).toBe('habit');
      const read = await as(me, 'get', `/habits/${habit.result!.id}`).expect(200);
      expect(read.body.habit).toMatchObject({ name: 'Walk', type: 'binary' });

      const logged = await ask(me, `log habit ${habit.result!.id}`);
      expect(logged.toolActions[0]!.preview.en).toBe('Mark habit “Walk” done today');
      const done = (await confirm(me, logged.toolActions[0]!.id).expect(200)).body as AiToolAction;
      expect(done).toMatchObject({ status: 'executed', result: { type: 'check_in' } });
      await confirm(me, logged.toolActions[0]!.id).expect(200);
      expect(await db.habitCheckIn.count({ where: { userId: me.id } })).toBe(1);

      const planned = await ask(me, 'plan focus 2027-01-15 09:00-10:30 Deep work');
      expect(planned.toolActions[0]!.preview.fa).toBe(
        'برنامه‌ریزی بلوک تمرکز «Deep work» در ۲۰۲۷-۰۱-۱۵، ۰۹:۰۰ تا ۱۰:۳۰',
      );
      const block = (await confirm(me, planned.toolActions[0]!.id).expect(200))
        .body as AiToolAction;
      expect(block.result?.type).toBe('planner_block');
      const row = await db.plannerBlock.findFirstOrThrow({ where: { id: block.result!.id } });
      expect(row).toMatchObject({ userId: me.id, startMinute: 540, endMinute: 630 });
    });

    it('re-validates at confirm time: a habit deleted meanwhile fails the action', async () => {
      const me = await ready('revalidate');
      const created = await as(me, 'post', '/habits')
        .send({ name: 'Floss', type: 'binary', schedule: { kind: 'daily' } })
        .expect(201);
      const habitId = created.body.habit.id as string;
      const [proposal] = (await ask(me, `log habit ${habitId}`)).toolActions as [AiToolAction];
      await as(me, 'delete', `/habits/${habitId}`).expect(204);
      const failed = (await confirm(me, proposal.id).expect(200)).body as AiToolAction;
      expect(failed).toMatchObject({ status: 'failed', errorCode: 'not_found', result: null });
      expect(await db.habitCheckIn.count({ where: { userId: me.id } })).toBe(0);
    });

    it('caps tool calls per answer', async () => {
      const me = await ready('cap');
      const exchange = await ask(
        me,
        ['create task: A', 'create task: B', 'create task: C', 'create task: D'].join('\n'),
      );
      expect(exchange.toolActions.map((a) => a.input.title)).toEqual(['A', 'B', 'C']);
      expect(exchange.refusedToolCalls).toEqual([{ tool: 'create_task', reason: 'limit' }]);
    });

    it('answers in Persian previews for a Persian request', async () => {
      const me = await ready('fa');
      const convo = await startConversation(me, { locale: 'fa' });
      const exchange = await ask(me, 'کار بساز: خرید نان', convo.id);
      expect(exchange.toolActions[0]!.preview.fa).toBe('ساختن کار «خرید نان»');
    });
  });

  describe('read-only tools', () => {
    it('run inside the turn as the user and are recorded as executed', async () => {
      const me = await ready('reads');
      await as(me, 'post', '/tasks')
        .send({ title: 'Overdue one', dueDate: '2026-01-01' })
        .expect(201);
      await as(me, 'post', '/tasks').send({ title: 'No date' }).expect(201);
      const goal = await as(me, 'post', '/goals')
        .send({ title: 'Run 100 km', type: 'personal' })
        .expect(201);
      const exchange = await ask(me, `list today\ngoal progress ${goal.body.id}`);
      const [list, progress] = exchange.toolActions as [AiToolAction, AiToolAction];
      expect(list).toMatchObject({ tool: 'list_today_tasks', risk: 'read', status: 'executed' });
      expect((list.data as { tasks: { title: string }[] }).tasks.map((t) => t.title)).toEqual([
        'Overdue one',
      ]);
      expect(progress).toMatchObject({ tool: 'get_goal_progress', status: 'executed' });
      expect(progress.data).toMatchObject({ goalId: goal.body.id });
      expect(progress.preview.en).toBe('Read progress of goal “Run 100 km”');
      // Read results are never stored; a read action cannot be confirmed into anything.
      const stored = (await as(me, 'get', '/ai/tool-actions').expect(200)).body.items;
      expect(stored.every((a: AiToolAction) => !('data' in a))).toBe(true);
      expect((await confirm(me, list.id).expect(200)).body.status).toBe('executed');
    });
  });

  describe('authorization', () => {
    it('another user’s action is 404 for list, confirm and reject', async () => {
      const a = await ready('owner-a');
      const b = await ready('owner-b');
      const [proposal] = (await ask(a, 'create task: Mine')).toolActions as [AiToolAction];
      await confirm(b, proposal.id).expect(404);
      await reject(b, proposal.id).expect(404);
      expect((await as(b, 'get', '/ai/tool-actions').expect(200)).body.items).toEqual([]);
      expect(
        (
          await as(b, 'get', `/ai/tool-actions?conversationId=${proposal.conversationId}`).expect(
            200,
          )
        ).body.items,
      ).toEqual([]);
      expect(await db.task.count({ where: { userId: b.id } })).toBe(0);
      const mine = await db.aiToolAction.findUniqueOrThrow({ where: { id: proposal.id } });
      expect(mine.status).toBe('proposed');
    });

    it('refuses a model-supplied id of another user’s habit or goal; nothing is stored', async () => {
      const a = await ready('foreign-a');
      const b = await ready('foreign-b');
      const habit = await as(b, 'post', '/habits')
        .send({ name: 'B habit', type: 'binary', schedule: { kind: 'daily' } })
        .expect(201);
      const goal = await as(b, 'post', '/goals')
        .send({ title: 'B goal', type: 'personal' })
        .expect(201);
      const exchange = await ask(
        a,
        `log habit ${habit.body.habit.id}\ngoal progress ${goal.body.id}`,
      );
      expect(exchange.toolActions).toEqual([]);
      expect(exchange.refusedToolCalls).toEqual([
        { tool: 'log_habit_check_in', reason: 'not_found' },
        { tool: 'get_goal_progress', reason: 'not_found' },
      ]);
      expect(await db.aiToolAction.count({ where: { userId: a.id } })).toBe(0);
      expect(await db.habitCheckIn.count({ where: { userId: b.id } })).toBe(0);
    });

    it('a source toggle that is off hides its tools, and blocks a pending confirm', async () => {
      const me = await ready('toggle', { tasksGoals: false });
      const off = await ask(me, 'create task: Hidden');
      expect(off.toolActions).toEqual([]);
      expect(off.assistantMessage.content).not.toContain('prepared');

      await as(me, 'put', '/ai/settings')
        .send({ sources: { tasksGoals: true } })
        .expect(200);
      const [proposal] = (await ask(me, 'create task: Later off')).toolActions as [AiToolAction];
      await as(me, 'put', '/ai/settings')
        .send({ sources: { tasksGoals: false } })
        .expect(200);
      const failed = (await confirm(me, proposal.id).expect(200)).body as AiToolAction;
      expect(failed).toMatchObject({ status: 'failed', errorCode: 'source_disabled' });
      expect(await db.task.count({ where: { userId: me.id } })).toBe(0);
    });

    it('turning the coach off blocks confirm with 403 AI_DISABLED; the proposal stays', async () => {
      const me = await ready('off');
      const [proposal] = (await ask(me, 'create task: Paused')).toolActions as [AiToolAction];
      await as(me, 'put', '/ai/settings').send({ enabled: false }).expect(200);
      const res = await confirm(me, proposal.id).expect(403);
      expect(res.body.error.code).toBe('AI_DISABLED');
      expect((await db.aiToolAction.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe(
        'proposed',
      );
      // Rejecting still works while off.
      await reject(me, proposal.id).expect(200);
    });

    it('the AI quota still applies: over it, no answer and no proposal', async () => {
      const me = await ready('quota');
      const convo = await startConversation(me);
      for (let i = 0; i < DAILY_REQUESTS; i += 1) {
        await as(me, 'post', `/ai/conversations/${convo.id}/messages`)
          .send({ content: `hello ${i}` })
          .expect(201);
      }
      const res = await as(me, 'post', `/ai/conversations/${convo.id}/messages`)
        .send({ content: 'create task: Over quota' })
        .expect(429);
      expect(res.body.error.code).toBe('AI_QUOTA_EXCEEDED');
      expect(await db.aiToolAction.count({ where: { userId: me.id } })).toBe(0);
    });

    it('requires a session and the CSRF token', async () => {
      await http().get('/api/v1/ai/tool-actions').expect(401);
      const me = await ready('csrf');
      const [proposal] = (await ask(me, 'create task: CSRF')).toolActions as [AiToolAction];
      await http()
        .post(`/api/v1/ai/tool-actions/${proposal.id}/confirm`)
        .set('Cookie', me.cookie)
        .set('Origin', ORIGIN)
        .expect(403);
      expect(await db.task.count({ where: { userId: me.id } })).toBe(0);
    });
  });

  describe('privacy', () => {
    it('exports tool actions; they cascade with the conversation and the account', async () => {
      const me = await ready('export');
      const [proposal] = (await ask(me, 'create task: Exported')).toolActions as [AiToolAction];
      const done = (await confirm(me, proposal.id).expect(200)).body as AiToolAction;
      const res = await as(me, 'post', '/account/export').send().expect(200);
      const ai = res.body.sections.ai as { toolActions: Record<string, unknown>[] };
      expect(ai.toolActions).toHaveLength(1);
      expect(ai.toolActions[0]).toMatchObject({
        id: proposal.id,
        tool: 'create_task',
        status: 'executed',
        input: { title: 'Exported' },
        preview: { en: 'Create task “Exported”' },
        resultType: 'task',
        resultId: done.result!.id,
      });

      // Deleting the conversation removes its actions; what they created stays.
      await as(me, 'delete', `/ai/conversations/${proposal.conversationId}`).expect(204);
      expect(await db.aiToolAction.count({ where: { userId: me.id } })).toBe(0);
      await as(me, 'get', `/tasks/${done.result!.id}`).expect(200);

      await ask(me, 'create task: Cascade');
      await db.user.delete({ where: { id: me.id } });
      expect(await db.aiToolAction.count({ where: { userId: me.id } })).toBe(0);
    });

    it('keeps the status and name CHECKs', async () => {
      const me = await ready('checks');
      const [proposal] = (await ask(me, 'create task: Check')).toolActions as [AiToolAction];
      await expect(
        db.$executeRaw`UPDATE ai_tool_actions SET status = 'done' WHERE id = ${proposal.id}::uuid`,
      ).rejects.toThrow(/ai_tool_actions_status_check/);
      await expect(
        db.$executeRaw`UPDATE ai_tool_actions SET tool_name = 'Drop Table' WHERE id = ${proposal.id}::uuid`,
      ).rejects.toThrow(/ai_tool_actions_tool_name_check/);
    });
  });
});
