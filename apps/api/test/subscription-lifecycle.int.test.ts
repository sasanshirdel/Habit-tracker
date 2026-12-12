import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { SUBSCRIPTION_GRACE_DAYS, type AccountPlan } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type {
  EntitlementService as EntitlementServiceType,
  LifecycleScanService as LifecycleScanServiceType,
  SubscriptionLifecycleService as SubscriptionLifecycleServiceType,
} from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-03, ADR-0076): the subscription lifecycle on a real PostgreSQL + Redis —
// every transition persisted with its append-only history row, invalid transitions refused with
// nothing written, idempotent event keys, concurrency (one live subscription per user, parallel
// events serialised), the hourly lifecycle scan (trial end, cancel at period end, grace, expiry;
// repeated and overlapping runs), entitlements following the state (grace keeps the plan, expiry
// falls back to free with grandfathering), export, cascade and user isolation. No payment provider.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAY = 86_400_000;

describe('subscription lifecycle (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let lifecycle: SubscriptionLifecycleServiceType;
  let scanner: LifecycleScanServiceType;
  let entitlements: EntitlementServiceType;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `lifecycle.${label}.${Date.now()}.${++seq}@example.test`;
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

  const as = (who: Signed, method: 'get' | 'post' | 'patch', path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const myPlan = async (who: Signed) =>
    (await as(who, 'get', '/account/plan').expect(200)).body as AccountPlan;
  const history = (userId: string) =>
    db.subscriptionEvent.findMany({
      where: { userId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
  const rowOf = (id: string) => db.userPlanAssignment.findUniqueOrThrow({ where: { id } });
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'applied';
    } catch (error) {
      expect((error as { code?: string }).code).toBe('INVALID_SUBSCRIPTION_TRANSITION');
      return (error as { reason: string }).reason;
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}lifecycle`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const billing = await import('../src/modules/billing/index.js');
    const { PrismaService } = await import('../src/database/index.js');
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
    lifecycle = app.get(billing.SubscriptionLifecycleService);
    entitlements = app.get(billing.EntitlementService);
    scanner = new billing.LifecycleScanService(app.get(PrismaService), lifecycle);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('every transition is persisted with an append-only history row; entitlements follow', async () => {
    const me = await signedUp('walk');
    const t0 = Date.now();
    const at = (days: number) => new Date(t0 + days * DAY);
    const trial = await lifecycle.apply({ userId: me.id, event: 'start_trial', now: at(0) });
    expect(trial).toMatchObject({ from: null, to: 'trial', replayed: false });
    let plan = await myPlan(me);
    expect(plan.plan!.key).toBe('pro');
    expect(plan.assignment).toMatchObject({
      status: 'trial',
      renewal: 'manual',
      graceEndsAt: null,
    });
    expect(new Date(plan.assignment!.endsAt!).getTime()).toBe(t0 + 14 * DAY);

    const id = trial.assignmentId;
    const steps: [Parameters<typeof lifecycle.apply>[0], string][] = [
      [{ userId: me.id, event: 'activate', periodEnd: at(30), now: at(1) }, 'active'],
      [{ userId: me.id, event: 'renew', periodEnd: at(60), now: at(2) }, 'active'],
      [{ userId: me.id, event: 'cancel', now: at(3) }, 'canceled'],
      [{ userId: me.id, event: 'resume', now: at(4) }, 'active'],
      [{ userId: me.id, event: 'payment_failed', now: at(5) }, 'past_due'],
      [{ userId: me.id, event: 'recover', periodEnd: at(90), now: at(6) }, 'active'],
      [{ userId: me.id, event: 'suspend', source: 'admin', now: at(7) }, 'suspended'],
      [{ userId: me.id, event: 'reinstate', source: 'admin', now: at(8) }, 'active'],
      [{ userId: me.id, event: 'expire', now: at(9) }, 'expired'],
      [{ userId: me.id, event: 'refund', assignmentId: id, now: at(10) }, 'refunded'],
    ];
    for (const [input, to] of steps) {
      const result = await lifecycle.apply(input);
      expect(result, input.event).toMatchObject({ assignmentId: id, to });
      expect((await rowOf(id)).status).toBe(to);
    }
    const past = await rowOf(id);
    expect(past.endsAt!.getTime()).toBe(t0 + 90 * DAY);

    const events = await history(me.id);
    expect(events.map((e) => `${e.fromStatus ?? 'none'}>${e.event}>${e.toStatus}`)).toEqual([
      'none>start_trial>trial',
      'trial>activate>active',
      'active>renew>active',
      'active>cancel>canceled',
      'canceled>resume>active',
      'active>payment_failed>past_due',
      'past_due>recover>active',
      'active>suspend>suspended',
      'suspended>reinstate>active',
      'active>expire>expired',
      'expired>refund>refunded',
    ]);
    expect(events.every((e) => e.assignmentId === id)).toBe(true);
    expect(events.find((e) => e.event === 'payment_failed')!.graceEndsAt!.getTime()).toBe(
      t0 + (60 + SUBSCRIPTION_GRACE_DAYS) * DAY,
    );
    expect(events.find((e) => e.event === 'suspend')!.source).toBe('admin');
    // Append-only.
    await expect(
      db.subscriptionEvent.update({ where: { id: events[0]!.id }, data: { toStatus: 'active' } }),
    ).rejects.toThrow(/append-only/);

    // Refunded: back to free, and a new subscription can start.
    plan = await myPlan(me);
    expect(plan.plan!.key).toBe('free');
    expect(plan.assignment).toBeNull();
    const again = await lifecycle.apply({ userId: me.id, event: 'admin_grant', source: 'admin' });
    expect(again.assignmentId).not.toBe(id);
    expect((await myPlan(me)).assignment).toMatchObject({ status: 'active', source: 'admin' });
  });

  it('invalid transitions are refused with a typed error and change nothing', async () => {
    const me = await signedUp('invalid');
    expect(await refusal(lifecycle.apply({ userId: me.id, event: 'renew' }))).toBe(
      'no_subscription',
    );
    const t = await lifecycle.apply({ userId: me.id, event: 'start_trial' });
    expect(await refusal(lifecycle.apply({ userId: me.id, event: 'start_trial' }))).toBe(
      'already_subscribed',
    );
    expect(await refusal(lifecycle.apply({ userId: me.id, event: 'refund' }))).toBe(
      'invalid_transition',
    );
    expect(
      await refusal(lifecycle.apply({ userId: me.id, event: 'renew', periodEnd: new Date() })),
    ).toBe('invalid_transition');
    // A canceled subscription still in force blocks a new one (resume it instead).
    await lifecycle.apply({ userId: me.id, event: 'cancel' });
    expect(await refusal(lifecycle.apply({ userId: me.id, event: 'admin_grant' }))).toBe(
      'already_subscribed',
    );
    // Resume after the period end is refused.
    expect(
      await refusal(
        lifecycle.apply({ userId: me.id, event: 'resume', now: new Date(Date.now() + 30 * DAY) }),
      ),
    ).toBe('no_subscription');
    expect((await rowOf(t.assignmentId)).status).toBe('canceled');
    expect((await history(me.id)).map((e) => e.event)).toEqual(['start_trial', 'cancel']);
    // The database refuses an invalid stored state too.
    await expect(
      db.userPlanAssignment.update({ where: { id: t.assignmentId }, data: { status: 'grace' } }),
    ).rejects.toThrow(/user_plan_assignments_grace_check|check/i);
    await expect(
      db.userPlanAssignment.update({ where: { id: t.assignmentId }, data: { status: 'paused' } }),
    ).rejects.toThrow(/user_plan_assignments_status_check|check/i);
  });

  it('event keys make an event idempotent', async () => {
    const me = await signedUp('idem');
    await lifecycle.apply({
      userId: me.id,
      event: 'activate',
      periodEnd: new Date(Date.now() + 30 * DAY),
    });
    const end = new Date(Date.now() + 60 * DAY);
    const first = await lifecycle.apply({
      userId: me.id,
      event: 'renew',
      periodEnd: end,
      eventKey: 'renew-1',
    });
    const replay = await lifecycle.apply({
      userId: me.id,
      event: 'renew',
      periodEnd: end,
      eventKey: 'renew-1',
    });
    expect(first.replayed).toBe(false);
    expect(replay).toMatchObject({
      replayed: true,
      assignmentId: first.assignmentId,
      to: 'active',
    });
    expect(
      await refusal(lifecycle.apply({ userId: me.id, event: 'cancel', eventKey: 'renew-1' })),
    ).toBe('event_key_reused');
    expect((await history(me.id)).filter((e) => e.event === 'renew')).toHaveLength(1);
  });

  it('parallel events serialise: one live subscription, each keyed event once', async () => {
    const me = await signedUp('race');
    const starts = await Promise.allSettled(
      Array.from({ length: 5 }, () => lifecycle.apply({ userId: me.id, event: 'start_trial' })),
    );
    expect(starts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of starts) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ reason: 'already_subscribed' });
    }
    const end = new Date(Date.now() + 40 * DAY);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        lifecycle.apply({ userId: me.id, event: 'activate', periodEnd: end, eventKey: 'convert' }),
      ),
    );
    expect(await db.userPlanAssignment.count({ where: { userId: me.id } })).toBe(1);
    expect((await history(me.id)).map((e) => e.event)).toEqual(['start_trial', 'activate']);
  });

  it('the lifecycle scan ends trials, canceled periods and grace; grace keeps the plan; reruns are no-ops', async () => {
    const t0 = Date.now();
    const trialUser = await signedUp('scan-trial');
    const cancelUser = await signedUp('scan-cancel');
    const graceUser = await signedUp('scan-grace');
    const openUser = await signedUp('scan-open');
    await lifecycle.apply({
      userId: trialUser.id,
      event: 'start_trial',
      periodEnd: new Date(t0 + DAY),
    });
    await lifecycle.apply({
      userId: cancelUser.id,
      event: 'activate',
      periodEnd: new Date(t0 + DAY),
    });
    await lifecycle.apply({ userId: cancelUser.id, event: 'cancel' });
    const g = await lifecycle.apply({
      userId: graceUser.id,
      event: 'activate',
      periodEnd: new Date(t0 + DAY),
    });
    await lifecycle.apply({ userId: openUser.id, event: 'admin_grant', source: 'admin' });

    // Before the period end nothing changes for them.
    await scanner.scan(new Date(t0 + DAY / 2));
    for (const u of [trialUser, cancelUser, graceUser, openUser]) {
      expect(await history(u.id)).not.toContainEqual(expect.objectContaining({ source: 'job' }));
    }

    // One hour after the period end: two overlapping scans apply each event once.
    const t1 = new Date(t0 + DAY + 3_600_000);
    await Promise.all([scanner.scan(t1), scanner.scan(t1)]);
    const statusOf = async (u: Signed) =>
      (
        await db.userPlanAssignment.findFirstOrThrow({
          where: { userId: u.id },
          orderBy: { createdAt: 'desc' },
        })
      ).status;
    expect(await statusOf(trialUser)).toBe('expired');
    expect(await statusOf(cancelUser)).toBe('expired');
    expect(await statusOf(graceUser)).toBe('grace');
    expect(await statusOf(openUser)).toBe('active');
    const graceRow = await rowOf(g.assignmentId);
    expect(graceRow.graceEndsAt!.getTime()).toBe(t0 + DAY + SUBSCRIPTION_GRACE_DAYS * DAY);
    for (const u of [trialUser, cancelUser, graceUser]) {
      expect((await history(u.id)).filter((e) => e.source === 'job')).toHaveLength(1);
    }
    // Entitlements follow: expired → free; grace keeps pro until the cutoff.
    expect((await entitlements.resolve(trialUser.id, t1)).plan!.key).toBe('free');
    expect((await entitlements.resolve(cancelUser.id, t1)).plan!.key).toBe('free');
    const inGrace = await entitlements.resolve(graceUser.id, t1);
    expect(inGrace.plan!.key).toBe('pro');
    expect(inGrace.limit('habits.active.max')).toBeNull();
    expect(
      (await entitlements.resolve(graceUser.id, new Date(graceRow.graceEndsAt!.getTime() + 1)))
        .plan!.key,
    ).toBe('free');

    // A rerun at the same instant is a no-op.
    await scanner.scan(t1);
    expect((await history(graceUser.id)).filter((e) => e.source === 'job')).toHaveLength(1);

    // Past the grace cutoff: expired (falls back to free).
    const t2 = new Date(graceRow.graceEndsAt!.getTime() + 3_600_000);
    await scanner.scan(t2);
    expect(await statusOf(graceUser)).toBe('expired');
    expect((await history(graceUser.id)).map((e) => `${e.event}>${e.toStatus}`)).toEqual([
      'activate>active',
      'period_ended>grace',
      'expire>expired',
    ]);
    expect(await statusOf(openUser)).toBe('active');
  });

  it('manual renewal during grace restores the plan before the cutoff', async () => {
    const me = await signedUp('renew-grace');
    const t0 = Date.now();
    const a = await lifecycle.apply({
      userId: me.id,
      event: 'activate',
      periodEnd: new Date(t0 + DAY),
    });
    await lifecycle.apply({
      userId: me.id,
      assignmentId: a.assignmentId,
      event: 'period_ended',
      source: 'job',
      now: new Date(t0 + 2 * DAY),
    });
    const renewed = await lifecycle.apply({
      userId: me.id,
      event: 'renew',
      periodEnd: new Date(t0 + 33 * DAY),
      now: new Date(t0 + 3 * DAY),
    });
    expect(renewed).toMatchObject({ from: 'grace', to: 'active' });
    const row = await rowOf(a.assignmentId);
    expect(row.graceEndsAt).toBeNull();
    expect(row.endsAt!.getTime()).toBe(t0 + 33 * DAY);
  });

  it('after expiry the user falls back to free and keeps what they have (grandfathering)', async () => {
    const me = await signedUp('grandfather');
    await lifecycle.apply({ userId: me.id, event: 'admin_grant', source: 'admin' });
    const created: string[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await as(me, 'post', '/habits')
        .send({
          name: `Habit ${i}`,
          type: 'binary',
          schedule: { kind: 'daily' },
          startsOn: '2026-01-01',
        })
        .expect(201);
      created.push(res.body.habit.id as string);
    }
    await lifecycle.apply({ userId: me.id, event: 'expire' });
    const plan = await myPlan(me);
    expect(plan.plan!.key).toBe('free');
    expect(plan.usage.activeHabits).toBe(11);
    const refused = await as(me, 'post', '/habits')
      .send({
        name: 'One more',
        type: 'binary',
        schedule: { kind: 'daily' },
        startsOn: '2026-01-01',
      })
      .expect(403);
    expect(refused.body.error.code).toBe('ENTITLEMENT_LIMIT');
    await as(me, 'patch', `/habits/${created[0]}`).send({ name: 'Still mine' }).expect(200);
  });

  it('history is exported, isolated per user and cascades with the account', async () => {
    const alice = await signedUp('export-a');
    const bob = await signedUp('export-b');
    const a = await lifecycle.apply({ userId: alice.id, event: 'start_trial' });
    await lifecycle.apply({ userId: alice.id, event: 'cancel' });
    await lifecycle.apply({ userId: bob.id, event: 'admin_grant', source: 'admin' });
    // Bob cannot act on Alice's subscription.
    expect(
      await refusal(
        lifecycle.apply({ userId: bob.id, assignmentId: a.assignmentId, event: 'expire' }),
      ),
    ).toBe('no_subscription');
    expect((await rowOf(a.assignmentId)).status).toBe('canceled');

    const exported = (await as(alice, 'post', '/account/export').send().expect(200)).body;
    const section = exported.sections.billing as {
      planAssignments: { id: string; status: string }[];
      subscriptionEvents: Record<string, unknown>[];
    };
    expect(section.planAssignments.map((r) => r.status)).toEqual(['canceled']);
    expect(section.subscriptionEvents.map((e) => e.event)).toEqual(['start_trial', 'cancel']);
    expect(section.subscriptionEvents[1]).toMatchObject({
      assignmentId: a.assignmentId,
      fromStatus: 'trial',
      toStatus: 'canceled',
      source: 'system',
    });
    expect(section.subscriptionEvents[0]).not.toHaveProperty('eventKey');
    const bobExport = (await as(bob, 'post', '/account/export').send().expect(200)).body;
    expect(JSON.stringify(bobExport)).not.toContain(a.assignmentId);

    await db.user.delete({ where: { id: alice.id } });
    expect(await db.subscriptionEvent.count({ where: { userId: alice.id } })).toBe(0);
    expect(await db.userPlanAssignment.count({ where: { userId: alice.id } })).toBe(0);
    expect(await db.subscriptionEvent.count({ where: { userId: bob.id } })).toBe(1);
  });
});
