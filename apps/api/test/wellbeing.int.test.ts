import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type {
  MoodRecord,
  MoodRecordList,
  WellbeingSettings,
  WellbeingSummary,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P5-05, ADR-0053): wellbeing check-ins through the whole app on a real
// PostgreSQL + Redis — off by default, every read and write refused (403) until an explicit opt-in
// that records the consent time, CRUD with the 1..5 CHECKs and the local date in the profile zone,
// the daily summary, owner scoping (404), opting out with and without deleting the data, bulk delete,
// the export section and the cascade of a hard account delete.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('wellbeing (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `wellbeing.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'fa', timezone })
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

  const as = (who: Signed, method: Method, path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const settings = async (who: Signed) =>
    (await as(who, 'get', '/wellbeing/settings').expect(200)).body as WellbeingSettings;
  const optIn = async (who: Signed) =>
    (await as(who, 'put', '/wellbeing/settings').send({ enabled: true, consent: true }).expect(200))
      .body as WellbeingSettings;
  const record = async (who: Signed, body: Record<string, unknown>) =>
    (await as(who, 'post', '/wellbeing/records').send(body).expect(201)).body as MoodRecord;
  const list = async (who: Signed, query: Record<string, string> = {}) =>
    (await as(who, 'get', '/wellbeing/records').query(query).expect(200)).body as MoodRecordList;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}wellbeing`;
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

  it('is off by default and refuses every read and write until the user opts in', async () => {
    const me = await signedUp('off');
    expect(await settings(me)).toEqual({ enabled: false, consentedAt: null, recordCount: 0 });
    expect(await db.wellbeingSettings.count({ where: { userId: me.id } })).toBe(0);
    for (const [method, path, body] of [
      ['get', '/wellbeing/records', undefined],
      ['get', '/wellbeing/summary', undefined],
      ['post', '/wellbeing/records', { mood: 3 }],
      ['patch', '/wellbeing/records/0192f3a0-0000-7000-8000-000000000000', { mood: 3 }],
    ] as const) {
      const res = await as(me, method, path).send(body).expect(403);
      expect(res.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'wellbeing_disabled' },
      });
    }
    expect(await db.moodRecord.count({ where: { userId: me.id } })).toBe(0);
    // Opting in without consent is refused.
    const noConsent = await as(me, 'put', '/wellbeing/settings')
      .send({ enabled: true })
      .expect(400);
    expect(noConsent.body.error.code).toBe('VALIDATION_FAILED');
    expect((await settings(me)).enabled).toBe(false);
    // Unauthenticated → 401.
    await http().get('/api/v1/wellbeing/settings').expect(401);
  });

  it('opting in records the consent time; re-saving keeps it; opting in again later renews it', async () => {
    const me = await signedUp('consent');
    const before = Date.now();
    const on = await optIn(me);
    expect(on.enabled).toBe(true);
    const consented = Date.parse(on.consentedAt!);
    expect(consented).toBeGreaterThanOrEqual(before - 1000);
    expect(consented).toBeLessThanOrEqual(Date.now() + 1000);
    expect((await optIn(me)).consentedAt).toBe(on.consentedAt);
    const off = (await as(me, 'put', '/wellbeing/settings').send({ enabled: false }).expect(200))
      .body as WellbeingSettings;
    expect(off).toMatchObject({ enabled: false, consentedAt: on.consentedAt });
    await new Promise((r) => setTimeout(r, 15));
    const again = await optIn(me);
    expect(Date.parse(again.consentedAt!)).toBeGreaterThan(consented);
    // The CHECK: enabled needs a consent time.
    await expect(
      db.$executeRaw`UPDATE wellbeing_settings SET consented_at = NULL WHERE user_id = ${me.id}::uuid`,
    ).rejects.toThrow(/wellbeing_settings_consent_check/);
  });

  it('creates, lists by local date in the profile zone, edits and deletes check-ins', async () => {
    const me = await signedUp('crud', 'Asia/Tehran');
    await optIn(me);
    // 22:00 UTC on 2026-11-30 is 01:30 on 2026-12-01 in Tehran.
    const late = await record(me, {
      recordedAt: '2026-11-30T22:00:00Z',
      mood: 4,
      note: '  خوب بود  ',
    });
    expect(late).toMatchObject({
      localDate: '2026-12-01',
      mood: 4,
      energy: null,
      stress: null,
      note: 'خوب بود',
    });
    const now = await record(me, { energy: 2, stress: 5 });
    const old = await record(me, { recordedAt: '2026-10-01T08:00:00Z', mood: 1 });
    const recent = await list(me, { from: '2026-11-01', to: '2027-06-30' });
    expect(recent.data.map((r) => r.id)).toEqual([now.id, late.id]);
    expect(
      (await list(me, { from: '2026-10-01', to: '2026-10-01' })).data.map((r) => r.id),
    ).toEqual([old.id]);
    const defaults = await list(me);
    expect(defaults.data.map((r) => r.id)).toContain(now.id);

    const edited = (
      await as(me, 'patch', `/wellbeing/records/${late.id}`)
        .send({ mood: null, energy: 3, note: null })
        .expect(200)
    ).body as MoodRecord;
    expect(edited).toMatchObject({ mood: null, energy: 3, note: null, localDate: '2026-12-01' });
    // An edit may not clear every metric.
    const empty = await as(me, 'patch', `/wellbeing/records/${late.id}`)
      .send({ energy: null })
      .expect(400);
    expect(empty.body.error.code).toBe('VALIDATION_FAILED');

    // Validation: no metric, out of range, a long note, the future, a long range.
    await as(me, 'post', '/wellbeing/records').send({ note: 'x' }).expect(400);
    await as(me, 'post', '/wellbeing/records').send({ mood: 6 }).expect(400);
    await as(me, 'post', '/wellbeing/records')
      .send({ mood: 3, note: 'x'.repeat(501) })
      .expect(400);
    await as(me, 'post', '/wellbeing/records')
      .send({ mood: 3, recordedAt: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(400);
    await as(me, 'get', '/wellbeing/records')
      .query({ from: '2026-01-01', to: '2027-01-02' })
      .expect(400);

    await as(me, 'delete', `/wellbeing/records/${old.id}`).expect(204);
    await as(me, 'delete', `/wellbeing/records/${old.id}`).expect(404);
    expect((await settings(me)).recordCount).toBe(2);

    // The CHECKs hold at the database too.
    await expect(
      db.$executeRaw`UPDATE mood_records SET mood = 9 WHERE id = ${now.id}::uuid`,
    ).rejects.toThrow(/mood_records_mood_check/);
    await expect(
      db.$executeRaw`UPDATE mood_records SET energy = NULL, stress = NULL WHERE id = ${now.id}::uuid`,
    ).rejects.toThrow(/mood_records_any_metric_check/);
  });

  it('summarises each day as the average per metric', async () => {
    const me = await signedUp('summary', 'UTC');
    await optIn(me);
    await record(me, { recordedAt: '2026-11-20T08:00:00Z', mood: 2, energy: 4 });
    await record(me, { recordedAt: '2026-11-20T18:00:00Z', mood: 3, stress: 1 });
    await record(me, { recordedAt: '2026-11-22T09:00:00Z', stress: 5 });
    const summary = (
      await as(me, 'get', '/wellbeing/summary')
        .query({ from: '2026-11-19', to: '2026-11-25' })
        .expect(200)
    ).body as WellbeingSummary;
    expect(summary).toEqual({
      from: '2026-11-19',
      to: '2026-11-25',
      days: [
        { date: '2026-11-20', count: 2, mood: 2.5, energy: 4, stress: 1 },
        { date: '2026-11-22', count: 1, mood: null, energy: null, stress: 5 },
      ],
    });
  });

  it('keeps at most 20 check-ins per local day', async () => {
    const me = await signedUp('limit', 'UTC');
    await optIn(me);
    const t = Date.parse('2026-11-10T00:00:00Z');
    await db.moodRecord.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        userId: me.id,
        recordedAt: new Date(t + i * 60_000),
        localDate: new Date('2026-11-10T00:00:00Z'),
        mood: 3,
      })),
    });
    const full = await as(me, 'post', '/wellbeing/records')
      .send({ mood: 3, recordedAt: '2026-11-10T12:00:00Z' })
      .expect(409);
    expect(full.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'daily_limit', limit: 20 },
    });
    await record(me, { mood: 3, recordedAt: '2026-11-11T12:00:00Z' });
  });

  it('another user’s check-in looks missing', async () => {
    const me = await signedUp('owner');
    const other = await signedUp('intruder');
    await optIn(me);
    await optIn(other);
    const mine = await record(me, { mood: 5 });
    await as(other, 'patch', `/wellbeing/records/${mine.id}`).send({ mood: 1 }).expect(404);
    await as(other, 'delete', `/wellbeing/records/${mine.id}`).expect(404);
    expect((await list(other)).data).toEqual([]);
    await as(other, 'delete', '/wellbeing/records').expect(200);
    expect((await list(me)).data.map((r) => r.id)).toEqual([mine.id]);
  });

  it('opting out keeps the data unless asked to delete it; deleting works while off', async () => {
    const me = await signedUp('optout');
    await optIn(me);
    const a = await record(me, { mood: 3 });
    await record(me, { stress: 2 });
    const kept = (await as(me, 'put', '/wellbeing/settings').send({ enabled: false }).expect(200))
      .body as WellbeingSettings;
    expect(kept).toMatchObject({ enabled: false, recordCount: 2 });
    await as(me, 'get', '/wellbeing/records').expect(403);
    // Deleting one, or everything, still works while the feature is off.
    await as(me, 'delete', `/wellbeing/records/${a.id}`).expect(204);
    expect((await as(me, 'delete', '/wellbeing/records').expect(200)).body).toEqual({ deleted: 1 });
    await optIn(me);
    await record(me, { energy: 4 });
    await record(me, { energy: 5 });
    const wiped = (
      await as(me, 'put', '/wellbeing/settings')
        .send({ enabled: false, deleteData: true })
        .expect(200)
    ).body as WellbeingSettings;
    expect(wiped).toMatchObject({ enabled: false, recordCount: 0 });
    expect(await db.moodRecord.count({ where: { userId: me.id } })).toBe(0);
    // Turning on with deleteData is refused.
    await as(me, 'put', '/wellbeing/settings')
      .send({ enabled: true, consent: true, deleteData: true })
      .expect(400);
  });

  it('bulk delete removes every record of the user only', async () => {
    const me = await signedUp('bulk');
    await optIn(me);
    for (const mood of [1, 2, 3]) await record(me, { mood });
    expect((await as(me, 'delete', '/wellbeing/records').expect(200)).body).toEqual({ deleted: 3 });
    expect((await list(me)).data).toEqual([]);
    expect((await settings(me)).enabled).toBe(true);
  });

  it('exports the settings with the consent time and every record, also while off', async () => {
    const me = await signedUp('export');
    const on = await optIn(me);
    const r = await record(me, { mood: 2, note: 'یادداشت' });
    await as(me, 'put', '/wellbeing/settings').send({ enabled: false }).expect(200);
    const res = await as(me, 'post', '/account/export').send().expect(200);
    const section = res.body.sections.wellbeing;
    expect(section.settings).toMatchObject({ enabled: false, consentedAt: on.consentedAt });
    expect(section.records).toEqual([r]);
  });

  it('a hard account delete cascades to the settings and every record', async () => {
    const me = await signedUp('cascade');
    await optIn(me);
    await record(me, { mood: 4 });
    await db.user.delete({ where: { id: me.id } });
    expect(await db.wellbeingSettings.count({ where: { userId: me.id } })).toBe(0);
    expect(await db.moodRecord.count({ where: { userId: me.id } })).toBe(0);
  });
});
