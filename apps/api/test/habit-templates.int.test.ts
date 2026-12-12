import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { HabitDetail } from '@habit/shared-types';
import {
  HABIT_TEMPLATES,
  HABIT_TEMPLATES_VERSION,
  habitTemplateById,
  habitTemplateCreateInput,
} from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P3-10, ADR-0038): the template library and the batch add through the whole
// app on a real PostgreSQL + Redis — session, CSRF, validation, atomicity, categories by name,
// idempotency by operation id, cross-user isolation and the account purge of the receipts.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post';

const item = (id: string, locale: 'en' | 'fa', categoryName: string | null = null) => ({
  habit: habitTemplateCreateInput(habitTemplateById(id)!, locale),
  categoryName,
  templateId: id,
});

describe('habit templates API (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `templates.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: ZONE })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  const as = (who: Signed, method: Method, path: string, options: { csrf?: boolean } = {}) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get' && options.csrf !== false) req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const activeHabits = async (who: Signed) =>
    (await as(who, 'get', '/habits?limit=100').expect(200)).body.data as HabitDetail[];
  const categories = async (who: Signed) =>
    (await as(who, 'get', '/habit-categories?limit=100').expect(200)).body.data as {
      id: string;
      name: string;
    }[];

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}templates`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const logger = new JsonLogger({
      service: 'api',
      level: 'error',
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
  });

  it('needs a session (and CSRF for the batch)', async () => {
    await http().get('/api/v1/habit-templates').expect(401);
    await http()
      .post('/api/v1/habits/from-templates')
      .set('Origin', ORIGIN)
      .send({ operationId: randomUUID(), items: [item('health.drink-water', 'en')] })
      .expect(401);
    const who = await signedUp('csrf');
    await as(who, 'post', '/habits/from-templates', { csrf: false })
      .send({ operationId: randomUUID(), items: [item('health.drink-water', 'en')] })
      .expect(403);
    expect(await activeHabits(who)).toHaveLength(0);
  });

  it('serves the whole library in both languages, cacheable', async () => {
    const who = await signedUp('library');
    const res = await as(who, 'get', '/habit-templates').expect(200);
    expect(res.headers['cache-control']).toBe('private, max-age=3600');
    expect(res.body.version).toBe(HABIT_TEMPLATES_VERSION);
    expect(res.body.categories).toHaveLength(8);
    expect(res.body.templates).toHaveLength(HABIT_TEMPLATES.length);
    expect(res.body.templates[0].text.fa.name).toMatch(/[\u0600-\u06FF]/);
  });

  it('adds a batch atomically, filing by category name (reused case-insensitively or created)', async () => {
    const who = await signedUp('batch');
    await as(who, 'post', '/habit-categories').send({ name: 'health' }).expect(201);
    const res = await as(who, 'post', '/habits/from-templates')
      .send({
        operationId: randomUUID(),
        items: [
          item('health.drink-water', 'en', 'Health'),
          item('fitness.walk', 'en', 'Fitness'),
          item('mindfulness.meditate', 'fa', 'ذهن‌آگاهی'),
          {
            ...item('learning.read', 'en'),
            habit: { ...item('learning.read', 'en').habit, name: 'Read novels' },
          },
        ],
      })
      .expect(201);
    expect(res.body).toMatchObject({ categoriesCreated: 2, replayed: false });
    expect(res.body.habitIds).toHaveLength(4);
    const habits = await activeHabits(who);
    expect(habits.map((h) => h.habit.name)).toEqual([
      'Drink water',
      'Go for a walk',
      'مراقبه',
      'Read novels',
    ]);
    const cats = await categories(who);
    expect(cats.map((c) => c.name)).toEqual(['health', 'Fitness', 'ذهن‌آگاهی']);
    expect(habits[0]!.habit.categoryId).toBe(cats[0]!.id);
    expect(habits[3]!.habit.categoryId).toBeNull();
    expect(habits[0]!.scheduleVersions[0]!.target).toEqual({ comparison: 'at_least', value: 8 });
  });

  it('is idempotent by operation id and refuses a reused id with another body', async () => {
    const who = await signedUp('idem');
    const body = {
      operationId: randomUUID(),
      items: [item('finance.track-spending', 'en', 'Finance')],
    };
    const first = await as(who, 'post', '/habits/from-templates').send(body).expect(201);
    const again = await as(who, 'post', '/habits/from-templates').send(body).expect(201);
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect(await activeHabits(who)).toHaveLength(1);
    const other = await as(who, 'post', '/habits/from-templates')
      .send({ ...body, items: [item('finance.weekly-budget', 'en')] })
      .expect(409);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // Concurrent retries add the habits once.
    const racing = { operationId: randomUUID(), items: [item('health.fruit-veg', 'en')] };
    const results = await Promise.all(
      [1, 2, 3].map(() => as(who, 'post', '/habits/from-templates').send(racing)),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(results.map((r) => JSON.stringify(r.body.habitIds))).size).toBe(1);
    expect(await activeHabits(who)).toHaveLength(2);
  });

  it('validates every item and writes nothing when one is invalid', async () => {
    const who = await signedUp('invalid');
    const bad = item('health.drink-water', 'en');
    const cases: unknown[] = [
      {},
      { operationId: randomUUID(), items: [] },
      { operationId: 'nope', items: [bad] },
      { operationId: randomUUID(), items: Array.from({ length: 11 }, () => bad) },
      { operationId: randomUUID(), items: [{ ...bad, habit: { ...bad.habit, target: null } }] },
      { operationId: randomUUID(), items: [{ ...bad, extra: true }] },
      {
        operationId: randomUUID(),
        items: [{ ...bad, categoryName: 'X', habit: { ...bad.habit, categoryId: randomUUID() } }],
      },
    ];
    for (const body of cases) {
      const res = await as(who, 'post', '/habits/from-templates')
        .send(body as object)
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    // One valid item and one with another user's (or a missing) category: all or nothing.
    const res = await as(who, 'post', '/habits/from-templates')
      .send({
        operationId: randomUUID(),
        items: [
          item('health.drink-water', 'en', 'Health'),
          { ...bad, habit: { ...bad.habit, categoryId: randomUUID() } },
        ],
      })
      .expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(await activeHabits(who)).toHaveLength(0);
    expect(await categories(who)).toHaveLength(0);
  });

  it('is owner-scoped: another user’s category id is refused and receipts are per user', async () => {
    const alice = await signedUp('alice');
    const bob = await signedUp('bob');
    const aliceCategory = (
      await as(alice, 'post', '/habit-categories').send({ name: 'Private' }).expect(201)
    ).body as { id: string };
    const base = item('learning.read', 'en');
    await as(bob, 'post', '/habits/from-templates')
      .send({
        operationId: randomUUID(),
        items: [{ ...base, habit: { ...base.habit, categoryId: aliceCategory.id } }],
      })
      .expect(404);
    // The same operation id is independent per user.
    const operationId = randomUUID();
    await as(alice, 'post', '/habits/from-templates')
      .send({ operationId, items: [item('learning.read', 'en', 'Private')] })
      .expect(201);
    const bobs = await as(bob, 'post', '/habits/from-templates')
      .send({ operationId, items: [item('learning.read', 'en', 'Private')] })
      .expect(201);
    expect(bobs.body.replayed).toBe(false);
    expect(bobs.body.categoriesCreated).toBe(1);
    const [aliceHabit] = await activeHabits(alice);
    const [bobHabit] = await activeHabits(bob);
    expect(aliceHabit!.habit.categoryId).toBe(aliceCategory.id);
    expect(bobHabit!.habit.categoryId).not.toBe(aliceCategory.id);
  });

  it('the account purge erases the batch receipts', async () => {
    const who = await signedUp('purge');
    await as(who, 'post', '/habits/from-templates')
      .send({ operationId: randomUUID(), items: [item('relationships.reach-out', 'en')] })
      .expect(201);
    expect(await db.habitBatchOperation.count({ where: { userId: who.id } })).toBe(1);
    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.habitBatchOperation.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.habit.count({ where: { userId: who.id } })).toBe(0);
  });
});
