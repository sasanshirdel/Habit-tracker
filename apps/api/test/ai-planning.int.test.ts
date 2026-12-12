import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { createAiProvider, FAKE_INVALID_OUTPUT_MARKER, NoneAiAdapter } from '@habit/ai';
import type { AiPlanDraft, Goal, PlannerView } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P7-06, ADR-0066): AI goal breakdown and weekly planning on real PostgreSQL
// + Redis inside the whole API, with the deterministic fake provider (no network). Covers: a
// breakdown is only a draft; apply creates linked milestones and tasks exactly once (also when
// raced) and only the kept items, with edits; foreign goal / draft → 404; consent and the source
// toggle; the quota; invalid output → AI_INVALID_OUTPUT; the weekly plan never overlaps existing
// blocks or leaves availability; the fallback with the none provider and when the quota is used
// up; apply of a week plan is idempotent; discard; expiry; export.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAILY_REQUESTS = 5;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

describe('AI goal breakdown and weekly planning (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `ai-planning.${label}.${Date.now()}.${++seq}@example.test`;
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
  const ready = async (label: string, sources: Record<string, boolean> = {}) => {
    const me = await signedUp(label);
    await enable(me, sources);
    return me;
  };
  const goalOf = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/goals')
        .send({ title: 'Learn Persian calligraphy', type: 'personal', ...body })
        .expect(201)
    ).body as Goal;
  const breakdown = (who: Signed, goalId: string, body: Record<string, unknown> = {}) =>
    as(who, 'post', `/ai/goals/${goalId}/breakdown`).send(body);
  const apply = (who: Signed, draftId: string, items: Record<string, unknown>[]) =>
    as(who, 'post', `/ai/plan-drafts/${draftId}/apply`).send({ items });
  const today = () => new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}ai-planning`;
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

  describe('goal breakdown', () => {
    it('proposes a validated, clamped draft and changes nothing', async () => {
      const me = await ready('propose');
      const target = addDays(today(), 60);
      const goal = await goalOf(me, { targetDate: target });
      const draft = (await breakdown(me, goal.id).expect(201)).body as AiPlanDraft;
      expect(draft).toMatchObject({
        kind: 'goal_breakdown',
        status: 'proposed',
        goalId: goal.id,
        weekPlan: null,
        result: null,
      });
      const plan = draft.breakdown!;
      expect(plan.milestones.map((m) => m.key)).toEqual(['m1', 'm2', 'm3']);
      expect(plan.milestones[0]!.title).toBe('Get started');
      expect(plan.milestones[0]!.tasks.map((t) => t.key)).toEqual(['m1.t1', 'm1.t2']);
      expect(plan.milestones[0]!.tasks[0]).toMatchObject({ urgent: true, important: true });
      // The fake's far-future dates are clamped to the goal's target date.
      expect(plan.range.end).toBe(target);
      expect(plan.milestones[2]!.targetDate).toBe(target);
      expect(plan.milestones[2]!.tasks[0]!.dueDate).toBe(target);
      expect(Date.parse(draft.expiresAt) - Date.parse(draft.createdAt)).toBe(15 * 60_000);
      expect(await db.task.count({ where: { userId: me.id } })).toBe(0);
      expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(0);
      // Persian locale → the Persian prompt.
      const fa = (await breakdown(me, goal.id, { locale: 'fa' }).expect(201)).body as AiPlanDraft;
      expect(fa.breakdown!.milestones[0]!.title).toBe('شروع کار');
      const usage = await db.aiUsageEvent.findMany({
        where: { userId: me.id, feature: 'goal_breakdown' },
      });
      expect(usage.map((u) => [u.status, u.promptKey])).toEqual(
        expect.arrayContaining([
          ['succeeded', 'goal_breakdown.system.en'],
          ['succeeded', 'goal_breakdown.system.fa'],
        ]),
      );
    });

    it('apply creates the kept milestones and linked tasks exactly once, with edits', async () => {
      const me = await ready('apply');
      const goal = await goalOf(me);
      const draft = (await breakdown(me, goal.id).expect(201)).body as AiPlanDraft;
      const items = [
        { key: 'm1', title: 'Gather tools' },
        { key: 'm1.t1' },
        { key: 'm2' },
        { key: 'm2.t1', title: 'Practise 30 minutes', date: addDays(today(), 3) },
        // m1.t2, m3 and m3.t1 are deselected.
      ];
      const [first, second] = await Promise.all([
        apply(me, draft.id, items),
        apply(me, draft.id, items),
      ]);
      expect([first.status, second.status]).toEqual([200, 200]);
      const done = (await as(me, 'get', `/ai/plan-drafts/${draft.id}`).expect(200))
        .body as AiPlanDraft;
      expect(done.status).toBe('applied');
      expect(done.result).toMatchObject({ milestones: 2, tasks: 2, blocks: 0, skipped: 0 });
      const milestones = await db.goalMilestone.findMany({
        where: { goalId: goal.id },
        orderBy: { position: 'asc' },
      });
      expect(milestones.map((m) => m.title)).toEqual(['Gather tools', 'Build momentum']);
      const tasks = await db.task.findMany({ where: { userId: me.id }, orderBy: { title: 'asc' } });
      expect(tasks.map((t) => [t.title, t.goalId])).toEqual([
        ['Practise 30 minutes', goal.id],
        ['Write down the first step', goal.id],
      ]);
      expect(tasks[0]!.dueDate!.toISOString().slice(0, 10)).toBe(addDays(today(), 3));
      expect(tasks[1]).toMatchObject({ urgent: true, important: true, estimatedMinutes: 30 });
      // Visible in the normal API (goal links).
      const links = await as(me, 'get', `/goals/${goal.id}/links`).expect(200);
      expect(JSON.stringify(links.body)).toContain('Practise 30 minutes');
      // Applying again creates nothing and answers the same draft.
      const again = (await apply(me, draft.id, items).expect(200)).body as AiPlanDraft;
      expect(again.result).toEqual(done.result);
      expect(await db.task.count({ where: { userId: me.id } })).toBe(2);
      expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(2);
      // Discard after apply is refused.
      const late = await as(me, 'post', `/ai/plan-drafts/${draft.id}/discard`).expect(409);
      expect(late.body.error.details).toEqual({ reason: 'already_applied' });
    });

    it('another user’s goal or draft answers 404', async () => {
      const owner = await ready('owner');
      const other = await ready('other');
      const goal = await goalOf(owner);
      const res = await breakdown(other, goal.id).expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      await breakdown(other, '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b').expect(404);
      const draft = (await breakdown(owner, goal.id).expect(201)).body as AiPlanDraft;
      await as(other, 'get', `/ai/plan-drafts/${draft.id}`).expect(404);
      await apply(other, draft.id, [{ key: 'm1' }]).expect(404);
      await as(other, 'post', `/ai/plan-drafts/${draft.id}/discard`).expect(404);
      expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(0);
    });

    it('is refused without consent or with the tasks & goals source off', async () => {
      const me = await signedUp('consent');
      const goal = await goalOf(me);
      const off = await breakdown(me, goal.id).expect(403);
      expect(off.body.error).toMatchObject({
        code: 'AI_DISABLED',
        details: { reason: 'ai_disabled' },
      });
      await as(me, 'post', '/ai/planning/week').send({}).expect(403);
      await enable(me, { tasksGoals: false });
      const source = await breakdown(me, goal.id).expect(403);
      expect(source.body.error).toMatchObject({
        code: 'AI_DISABLED',
        details: { reason: 'source_disabled' },
      });
      // A draft made while on cannot be applied once the source is turned off.
      await enable(me, { tasksGoals: true });
      const draft = (await breakdown(me, goal.id).expect(201)).body as AiPlanDraft;
      await enable(me, { tasksGoals: false });
      await apply(me, draft.id, [{ key: 'm1' }]).expect(403);
      expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(0);
      expect(await db.aiUsageEvent.count({ where: { userId: me.id } })).toBe(1);
    });

    it('enforces the AI quota', async () => {
      const me = await ready('quota');
      const goal = await goalOf(me);
      for (let i = 0; i < DAILY_REQUESTS; i += 1) await breakdown(me, goal.id).expect(201);
      const res = await breakdown(me, goal.id).expect(429);
      expect(res.body.error.code).toBe('AI_QUOTA_EXCEEDED');
      expect(res.headers['retry-after']).toBeDefined();
      // A weekly plan still works: it falls back to the deterministic plan.
      const week = (await as(me, 'post', '/ai/planning/week').send({}).expect(201))
        .body as AiPlanDraft;
      expect(week.weekPlan).toMatchObject({ source: 'deterministic' });
    });

    it('unusable AI output answers 502 AI_INVALID_OUTPUT and stores nothing', async () => {
      const me = await ready('invalid');
      const goal = await goalOf(me, { title: `Plan ${FAKE_INVALID_OUTPUT_MARKER}` });
      const res = await breakdown(me, goal.id).expect(502);
      expect(res.body.error.code).toBe('AI_INVALID_OUTPUT');
      expect(JSON.stringify(res.body)).not.toContain('not json');
      expect(await db.aiPlanDraft.count({ where: { userId: me.id } })).toBe(0);
    });

    it('discard, expiry and the export', async () => {
      const me = await ready('discard');
      const goal = await goalOf(me);
      const a = (await breakdown(me, goal.id).expect(201)).body as AiPlanDraft;
      const discarded = (await as(me, 'post', `/ai/plan-drafts/${a.id}/discard`).expect(200))
        .body as AiPlanDraft;
      expect(discarded.status).toBe('discarded');
      await as(me, 'post', `/ai/plan-drafts/${a.id}/discard`).expect(200);
      const refused = await apply(me, a.id, [{ key: 'm1' }]).expect(409);
      expect(refused.body.error.details).toEqual({ reason: 'discarded' });

      const b = (await breakdown(me, goal.id).expect(201)).body as AiPlanDraft;
      await db.aiPlanDraft.update({
        where: { id: b.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const expired = await apply(me, b.id, [{ key: 'm1' }]).expect(409);
      expect(expired.body.error.details).toEqual({ reason: 'expired' });
      expect((await as(me, 'get', `/ai/plan-drafts/${b.id}`).expect(200)).body.status).toBe(
        'expired',
      );
      expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(0);

      const exported = await as(me, 'post', '/account/export').send().expect(200);
      const drafts = exported.body.sections.ai.planDrafts;
      expect(drafts?.map((d: { id: string }) => d.id).sort()).toEqual([a.id, b.id].sort());
    });
  });

  describe('weekly planning', () => {
    async function withTasks(label: string) {
      const me = await ready(label);
      // A week fully in the future: no "now" or date-boundary effects.
      const monday = (() => {
        let d = addDays(today(), 14);
        while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1);
        return d;
      })();
      for (const [i, title] of ['Write report', 'Prepare slides', 'Call the bank'].entries()) {
        await as(me, 'post', '/tasks')
          .send({
            title,
            estimatedMinutes: 60 + i * 30,
            dueDate: addDays(monday, 2),
            priority: 'high',
          })
          .expect(201);
      }
      // An existing block on Monday 09:00–11:00 and a short availability window (09:00–13:00).
      await as(me, 'put', '/planner/availability')
        .send({
          days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
            weekday,
            startMinute: 9 * 60,
            endMinute: 13 * 60,
          })),
        })
        .expect(200);
      await as(me, 'post', '/planner/blocks')
        .send({
          date: monday,
          startMinute: 9 * 60,
          endMinute: 11 * 60,
          kind: 'event',
          title: 'Meeting',
        })
        .expect(201);
      return { me, monday };
    }

    const checkFeasible = async (me: Signed, from: string, to: string) => {
      const view = (await as(me, 'get', `/planner?from=${from}&to=${to}`).expect(200))
        .body as PlannerView;
      expect(
        view.conflicts.filter((c) =>
          ['overlap', 'buffer_overlap', 'outside_availability', 'over_capacity'].includes(c.type),
        ),
      ).toEqual([]);
      return view;
    };

    it('proposes AI-ranked blocks that never overlap or leave availability; apply is idempotent', async () => {
      const { me, monday } = await withTasks('week');
      const draft = (
        await as(me, 'post', '/ai/planning/week')
          .send({ date: addDays(monday, 3) })
          .expect(201)
      ).body as AiPlanDraft;
      const plan = draft.weekPlan!;
      expect(plan).toMatchObject({
        weekStart: monday,
        weekEnd: addDays(monday, 6),
        source: 'ai',
        fallbackReason: null,
        unplannedTasks: 0,
      });
      expect(plan.blocks).toHaveLength(3);
      for (const b of plan.blocks) {
        expect(b.rationale).toMatch(/free time/);
        expect(b.startMinute).toBeGreaterThanOrEqual(9 * 60);
        expect(b.endMinute + b.bufferAfterMinutes).toBeLessThanOrEqual(13 * 60);
        if (b.date === monday) expect(b.startMinute).toBeGreaterThanOrEqual(11 * 60);
      }
      expect(await db.plannerBlock.count({ where: { userId: me.id } })).toBe(1);

      const keys = plan.blocks.map((b) => ({ key: b.key }));
      const [one, two] = await Promise.all([apply(me, draft.id, keys), apply(me, draft.id, keys)]);
      expect([one.status, two.status]).toEqual([200, 200]);
      const done = (await as(me, 'get', `/ai/plan-drafts/${draft.id}`).expect(200))
        .body as AiPlanDraft;
      expect(done.result).toMatchObject({ blocks: 3, skipped: 0 });
      expect(await db.plannerBlock.count({ where: { userId: me.id } })).toBe(4);
      await apply(me, draft.id, keys).expect(200);
      expect(await db.plannerBlock.count({ where: { userId: me.id } })).toBe(4);
      const view = await checkFeasible(me, monday, addDays(monday, 6));
      expect(view.blocks.filter((b) => b.taskId !== null)).toHaveLength(3);
    });

    it('only the selected blocks are created; a block that no longer fits is skipped', async () => {
      const { me, monday } = await withTasks('select');
      const draft = (await as(me, 'post', '/ai/planning/week').send({ date: monday }).expect(201))
        .body as AiPlanDraft;
      const [first, second] = draft.weekPlan!.blocks;
      // Someone fills the first block's time before the apply.
      await as(me, 'post', '/planner/blocks')
        .send({
          date: first!.date,
          startMinute: first!.startMinute,
          endMinute: first!.endMinute,
          kind: 'event',
          title: 'Taken',
        })
        .expect(201);
      const done = (
        await apply(me, draft.id, [{ key: first!.key }, { key: second!.key }]).expect(200)
      ).body as AiPlanDraft;
      expect(done.result).toMatchObject({ blocks: 1, skipped: 1 });
      const created = await db.plannerBlock.findMany({
        where: { userId: me.id, taskId: { not: null } },
      });
      expect(created.map((b) => b.taskId)).toEqual([second!.taskId]);
    });

    it('falls back to the deterministic plan when the provider is none', async () => {
      const { me, monday } = await withTasks('none');
      const { AiGateway } = await import('../src/modules/ai/ai-gateway.js');
      const gateway = app.get(AiGateway) as unknown as { deps: Record<string, unknown> };
      const original = gateway.deps;
      gateway.deps = { ...original, provider: createAiProvider(new NoneAiAdapter()) };
      try {
        const draft = (await as(me, 'post', '/ai/planning/week').send({ date: monday }).expect(201))
          .body as AiPlanDraft;
        expect(draft.weekPlan).toMatchObject({
          source: 'deterministic',
          fallbackReason: 'ai_unavailable',
        });
        expect(draft.weekPlan!.blocks).toHaveLength(3);
        expect(draft.weekPlan!.blocks.every((b) => b.rationale === null)).toBe(true);
        // The breakdown has no fallback: it answers AI_UNAVAILABLE.
        const goal = await goalOf(me);
        expect((await breakdown(me, goal.id).expect(503)).body.error.code).toBe('AI_UNAVAILABLE');
        await apply(
          me,
          draft.id,
          draft.weekPlan!.blocks.map((b) => ({ key: b.key })),
        ).expect(200);
      } finally {
        gateway.deps = original;
      }
      await checkFeasible(me, monday, addDays(monday, 6));
      expect(await db.aiUsageEvent.count({ where: { userId: me.id } })).toBe(0);
    });
  });
});
