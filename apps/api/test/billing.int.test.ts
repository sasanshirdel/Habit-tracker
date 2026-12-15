import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { ENTITLEMENT_KEYS, type AccountPlan, type PlanCatalog } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PlanCatalogService as PlanCatalogServiceType } from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-01, ADR-0074): the plan catalog on a real PostgreSQL + Redis — the
// migration's seed (equal to PLAN_CATALOG_SEED, idempotent when re-run), versioning (a new
// published version leaves users on the old one untouched), the immutability triggers, the free
// fallback, GET /plans and GET /account/plan, user isolation, export and cascade. Writes to the
// catalog use throwaway plan keys so the seeded free/pro plans stay as migrated.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MIGRATION = new URL(
  '../prisma/migrations/20261226090000_plans_entitlements/migration.sql',
  import.meta.url,
);

describe('plans and entitlements (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let catalog: PlanCatalogServiceType;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const uniq = () => `${Date.now().toString(36)}${++seq}`;

  async function signedUp(label: string) {
    const email = `plans.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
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

  const as = (who: Signed, method: 'get' | 'post', path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const myPlan = async (who: Signed) =>
    (await as(who, 'get', '/account/plan').expect(200)).body as AccountPlan;
  const plans = async (who: Signed) =>
    (await as(who, 'get', '/plans').expect(200)).body as PlanCatalog;
  const limitOf = (p: AccountPlan, key: string) => p.entitlements.find((e) => e.key === key)?.limit;

  /** A throwaway plan with a published version 1. */
  async function testPlan(habits: number) {
    const key = `t_${uniq()}`;
    await db.plan.create({
      data: { key, names: { en: `Test ${key}`, fa: `آزمون ${key}` }, sortOrder: 90 },
    });
    const v1 = await catalog.createDraftVersion(key, {
      entitlements: { 'habits.active.max': habits, 'ai.coach': false },
      prices: [
        { currency: 'USD', amountMinor: 250, interval: 'month', active: true },
        { currency: 'IRR', amountMinor: 1_500_000, interval: 'month' },
      ],
    });
    await catalog.publishVersion(v1.id);
    return { key, v1 };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}plans`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const { PlanCatalogService } = await import('../src/modules/billing/index.js');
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
    catalog = app.get(PlanCatalogService);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('the migration seeded exactly PLAN_CATALOG_SEED, and re-running the seed changes nothing', async () => {
    const { PLAN_CATALOG_SEED } = await import('../src/modules/billing/index.js');
    const snapshot = async () =>
      db.plan.findMany({
        where: { key: { in: PLAN_CATALOG_SEED.map((p) => p.key) } },
        orderBy: { key: 'asc' },
        include: {
          versions: {
            orderBy: { version: 'asc' },
            include: {
              entitlements: { orderBy: { key: 'asc' } },
              prices: { orderBy: [{ currency: 'asc' }, { interval: 'asc' }] },
            },
          },
        },
      });
    const before = await snapshot();
    for (const seed of PLAN_CATALOG_SEED) {
      const plan = before.find((p) => p.key === seed.key)!;
      expect(plan).toMatchObject({ names: seed.names, sortOrder: seed.sortOrder, active: true });
      const v1 = plan.versions.find((v) => v.version === 1)!;
      expect(v1.status).not.toBe('draft');
      expect(v1.publishedAt).toBeInstanceOf(Date);
      expect(
        Object.fromEntries(
          v1.entitlements.map((e) => [
            e.key,
            e.kind === 'boolean'
              ? e.boolValue
              : e.limitValue === null
                ? null
                : Number(e.limitValue),
          ]),
        ),
      ).toEqual(seed.entitlements);
      expect(
        v1.prices.map((p) => ({
          currency: p.currency,
          amountMinor: Number(p.amountMinor),
          interval: p.interval,
        })),
      ).toEqual(
        [...seed.prices].sort(
          (a, b) => a.currency.localeCompare(b.currency) || a.interval.localeCompare(b.interval),
        ),
      );
      // Every seeded price is a hidden placeholder until the owner decides (decision #64).
      for (const p of v1.prices)
        expect({ active: p.active, placeholder: p.placeholder }).toEqual({
          active: false,
          placeholder: true,
        });
    }

    const sql = readFileSync(MIGRATION, 'utf8');
    const seedSql = sql.slice(sql.indexOf('-- seed:begin'), sql.indexOf('-- seed:end'));
    const statements = seedSql
      .split(/;\s*\n/)
      .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
      .filter((s) => s.length > 0);
    expect(statements).toHaveLength(5);
    for (let round = 0; round < 2; round++) {
      for (const statement of statements) await db.$executeRawUnsafe(statement);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('GET /plans and GET /account/plan need a session', async () => {
    expect((await http().get('/api/v1/plans').expect(401)).body.error.code).toBe('UNAUTHENTICATED');
    expect((await http().get('/api/v1/account/plan').expect(401)).body.error.code).toBe(
      'UNAUTHENTICATED',
    );
  });

  it('GET /plans lists active plans with their published version; placeholder and inactive prices are hidden', async () => {
    const me = await signedUp('catalog');
    const { key } = await testPlan(4);
    const body = await plans(me);
    const free = body.plans.find((p) => p.key === 'free')!;
    const pro = body.plans.find((p) => p.key === 'pro')!;
    expect(free.names).toEqual({ en: 'Free', fa: 'رایگان' });
    expect(pro.prices).toEqual([]);
    expect(free.entitlements.map((e) => e.key)).toEqual(ENTITLEMENT_KEYS);
    expect(free.entitlements.find((e) => e.key === 'habits.active.max')).toEqual({
      key: 'habits.active.max',
      kind: 'limit',
      enabled: null,
      limit: 10,
    });
    expect(pro.entitlements.find((e) => e.key === 'habits.active.max')!.limit).toBeNull();
    const mine = body.plans.find((p) => p.key === key)!;
    expect(mine.prices).toEqual([{ currency: 'USD', amountMinor: 250, interval: 'month' }]);
    // An inactive plan disappears from the catalog.
    await db.plan.update({ where: { key }, data: { active: false } });
    expect((await plans(me)).plans.some((p) => p.key === key)).toBe(false);
    expect(body.plans.indexOf(free)).toBeLessThan(body.plans.indexOf(pro));
  });

  it('a new account is on the published free version with no assignment', async () => {
    const me = await signedUp('free');
    const body = await myPlan(me);
    expect(body.plan).toMatchObject({ key: 'free', names: { en: 'Free', fa: 'رایگان' } });
    expect(body.assignment).toBeNull();
    expect(body.usage).toEqual({ activeHabits: 0, activeGoals: 0 });
    expect(limitOf(body, 'goals.active.max')).toBe(3);
    expect(body.entitlements.find((e) => e.key === 'ai.coach')!.enabled).toBe(true);
    expect(await db.userPlanAssignment.count({ where: { userId: me.id } })).toBe(0);
  });

  it('changing a plan creates a new version; assigned users keep theirs, isolated per user', async () => {
    const alice = await signedUp('alice');
    const bob = await signedUp('bob');
    const { key, v1 } = await testPlan(5);
    await db.userPlanAssignment.create({
      data: {
        userId: alice.id,
        planVersionId: v1.id,
        status: 'active',
        source: 'admin',
        startsAt: new Date(Date.now() - 60_000),
      },
    });
    const aliceBefore = await myPlan(alice);
    expect(aliceBefore.plan).toMatchObject({ key, version: 1 });
    expect(aliceBefore.assignment).toMatchObject({
      status: 'active',
      source: 'admin',
      endsAt: null,
    });
    expect(limitOf(aliceBefore, 'habits.active.max')).toBe(5);
    // Bob is untouched by Alice's assignment.
    expect((await myPlan(bob)).plan!.key).toBe('free');

    const v2 = await catalog.createDraftVersion(key, {
      notes: 'More habits',
      entitlements: { 'habits.active.max': 7, 'ai.coach': true },
    });
    expect(v2.version).toBe(2);
    // A draft is invisible and cannot be assigned.
    expect((await plans(bob)).plans.find((p) => p.key === key)!.version).toBe(1);
    await expect(
      db.userPlanAssignment.create({
        data: {
          userId: bob.id,
          planVersionId: v2.id,
          status: 'active',
          source: 'admin',
          startsAt: new Date(),
        },
      }),
    ).rejects.toThrow(/draft plan version cannot be assigned/);

    await catalog.publishVersion(v2.id);
    const versions = await db.planVersion.findMany({
      where: { plan: { key } },
      orderBy: { version: 'asc' },
    });
    expect(versions.map((v) => v.status)).toEqual(['retired', 'published']);
    expect((await plans(bob)).plans.find((p) => p.key === key)!.version).toBe(2);
    // Alice stays on version 1 with its limits.
    const aliceAfter = await myPlan(alice);
    expect(aliceAfter.plan).toMatchObject({ key, version: 1 });
    expect(limitOf(aliceAfter, 'habits.active.max')).toBe(5);
    expect(aliceAfter.entitlements.find((e) => e.key === 'ai.coach')!.enabled).toBe(false);
    // Bob, assigned now, gets version 2.
    await db.userPlanAssignment.create({
      data: {
        userId: bob.id,
        planVersionId: v2.id,
        status: 'trial',
        source: 'admin',
        startsAt: new Date(Date.now() - 1000),
        endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const bobPlan = await myPlan(bob);
    expect(bobPlan.plan).toMatchObject({ key, version: 2 });
    expect(bobPlan.assignment!.status).toBe('trial');
    expect(limitOf(bobPlan, 'habits.active.max')).toBe(7);

    await expect(catalog.publishVersion(v2.id)).rejects.toMatchObject({
      reason: 'version_not_draft',
    });
    await expect(
      catalog.createDraftVersion(key, { entitlements: { 'nope.key': true } as never }),
    ).rejects.toMatchObject({ reason: 'unknown_entitlement' });
    await expect(
      catalog.createDraftVersion(key, { entitlements: { 'ai.coach': 3 as never } }),
    ).rejects.toMatchObject({ reason: 'invalid_entitlement_value' });
    await expect(
      catalog.createDraftVersion('no_such_plan', { entitlements: {} }),
    ).rejects.toMatchObject({ reason: 'plan_not_found' });
  });

  it('published versions, their entitlements and price amounts are immutable', async () => {
    const { v1 } = await testPlan(3);
    const ent = await db.planEntitlement.findFirstOrThrow({
      where: { planVersionId: v1.id, key: 'habits.active.max' },
    });
    await expect(
      db.planEntitlement.update({ where: { id: ent.id }, data: { limitValue: 99n } }),
    ).rejects.toThrow(/published/);
    await expect(db.planEntitlement.delete({ where: { id: ent.id } })).rejects.toThrow(/published/);
    await expect(
      db.planEntitlement.create({
        data: { planVersionId: v1.id, key: 'integrations', kind: 'boolean', boolValue: true },
      }),
    ).rejects.toThrow(/published/);
    const price = await db.planPrice.findFirstOrThrow({
      where: { planVersionId: v1.id, currency: 'IRR' },
    });
    await expect(
      db.planPrice.update({ where: { id: price.id }, data: { amountMinor: 1n } }),
    ).rejects.toThrow(/published/);
    // Offering or withdrawing a price is allowed; a placeholder can never be active.
    await expect(
      db.planPrice.update({ where: { id: price.id }, data: { active: true } }),
    ).rejects.toThrow(/plan_prices_placeholder_check/);
    await db.planPrice.update({
      where: { id: price.id },
      data: { active: true, placeholder: false },
    });
    await db.planPrice.update({ where: { id: price.id }, data: { active: false } });
    await expect(
      db.planVersion.update({ where: { id: v1.id }, data: { notes: 'edited' } }),
    ).rejects.toThrow(/immutable/);
    await expect(db.planVersion.delete({ where: { id: v1.id } })).rejects.toThrow(/never deleted/);
    await expect(
      db.planVersion.update({ where: { id: v1.id }, data: { version: 9 } }),
    ).rejects.toThrow(/immutable/);
    await db.planVersion.update({
      where: { id: v1.id },
      data: { status: 'retired', retiredAt: new Date() },
    });
    await expect(
      db.planVersion.update({
        where: { id: v1.id },
        data: { status: 'published', retiredAt: null },
      }),
    ).rejects.toThrow(/immutable/);
    // A draft can still be edited and deleted (with its children).
    const { key } = await testPlan(1);
    const draft = await catalog.createDraftVersion(key, {
      entitlements: { 'goals.active.max': 2 },
      prices: [{ currency: 'USD', amountMinor: 100, interval: 'year' }],
    });
    await db.planEntitlement.updateMany({
      where: { planVersionId: draft.id },
      data: { limitValue: 4n },
    });
    await db.planVersion.delete({ where: { id: draft.id } });
    expect(await db.planPrice.count({ where: { planVersionId: draft.id } })).toBe(0);
  });

  it('expired, ended and future assignments fall back to free; one active/trial per user', async () => {
    const me = await signedUp('fallback');
    const { v1 } = await testPlan(2);
    const now = Date.now();
    await db.userPlanAssignment.createMany({
      data: [
        {
          userId: me.id,
          planVersionId: v1.id,
          status: 'expired',
          source: 'admin',
          startsAt: new Date(now - 10 * 86_400_000),
        },
        {
          userId: me.id,
          planVersionId: v1.id,
          status: 'canceled',
          source: 'admin',
          startsAt: new Date(now - 9 * 86_400_000),
          endsAt: new Date(now - 86_400_000),
        },
        {
          userId: me.id,
          planVersionId: v1.id,
          status: 'active',
          source: 'admin',
          startsAt: new Date(now + 86_400_000),
        },
      ],
    });
    const body = await myPlan(me);
    expect(body.plan!.key).toBe('free');
    expect(body.assignment).toBeNull();
    await expect(
      db.userPlanAssignment.create({
        data: {
          userId: me.id,
          planVersionId: v1.id,
          status: 'trial',
          source: 'admin',
          startsAt: new Date(now),
          endsAt: new Date(now + 1000),
        },
      }),
    ).rejects.toThrow(/user_plan_assignments_one_current_per_user|Unique constraint/);
    await expect(
      db.userPlanAssignment.create({
        data: {
          userId: me.id,
          planVersionId: v1.id,
          status: 'canceled',
          source: 'stripe',
          startsAt: new Date(now),
        },
      }),
    ).rejects.toThrow(/user_plan_assignments_source_check/);
  });

  it('assignments are exported with the plan key and version, and cascade with the account', async () => {
    const me = await signedUp('export');
    const { key, v1 } = await testPlan(6);
    const row = await db.userPlanAssignment.create({
      data: {
        userId: me.id,
        planVersionId: v1.id,
        status: 'active',
        source: 'admin',
        startsAt: new Date(Date.now() - 1000),
      },
    });
    const exported = (await as(me, 'post', '/account/export').send().expect(200)).body;
    expect(exported.sections.billing).toEqual({
      planAssignments: [
        {
          id: row.id,
          plan: key,
          planVersion: 1,
          status: 'active',
          source: 'admin',
          renewal: 'manual',
          startsAt: row.startsAt.toISOString(),
          endsAt: null,
          graceEndsAt: null,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      ],
      subscriptionEvents: [],
      payments: [],
      paymentSubscriptions: [],
      couponRedemptions: [],
      paymentRefunds: [],
    });
    // The catalog is not user data and never in the export.
    expect(JSON.stringify(exported)).not.toContain('habits.active.max');
    await db.user.delete({ where: { id: me.id } });
    expect(await db.userPlanAssignment.count({ where: { id: row.id } })).toBe(0);
    expect(await db.planVersion.count({ where: { id: v1.id } })).toBe(1);
  });

  it('P9-07: with PAYMENTS_PROVIDER=none the webhook route answers 404 and the reconciliation is a no-op', async () => {
    const billing = await import('../src/modules/billing/index.js');
    const { PrismaService } = await import('../src/database/index.js');
    const before = await db.paymentWebhookEvent.count();
    for (const provider of ['none', 'fake', 'stripe']) {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/billing/webhooks/${provider}`)
        .set('Content-Type', 'application/json')
        .set('fake-signature', 't=1,v1=00')
        .send('{"id":"evt_none"}')
        .expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await db.paymentWebhookEvent.count()).toBe(before);
    const registry = app.get(billing.PAYMENT_REGISTRY);
    const reconciler = new billing.PaymentsReconcileService(
      app.get(PrismaService),
      app.get(billing.PaymentWebhookService),
      app.get(billing.SubscriptionLifecycleService),
      registry,
    );
    expect(Object.values(await reconciler.reconcile(new Date())).every((n) => n === 0)).toBe(true);
  });
});
