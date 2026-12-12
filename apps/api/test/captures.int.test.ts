import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type {
  Capture,
  CaptureConversion,
  CaptureList,
  JournalEntry,
  JournalEntryList,
  Task,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P5-04, ADR-0052): quick capture through the whole app on a real PostgreSQL
// + Redis — capture, list (paging, inboxCount), edit with expectedVersion, convert to a task
// (title = first line, notes = rest, overrides) and to a journal entry (local date in the profile
// zone, searchable through the journal's normalised search), one transaction (a converted capture
// cannot be converted again), discard / restore / delete, owner scoping (404) and the CHECKs. The
// export section is covered in privacy.int.test.ts.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('captures (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `capture.${label}.${Date.now()}.${++seq}@example.test`;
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
  const capture = async (who: Signed, text: string) =>
    (await as(who, 'post', '/captures').send({ text }).expect(201)).body as Capture;
  const list = async (who: Signed, query: Record<string, string | number> = {}) =>
    (await as(who, 'get', '/captures').query(query).expect(200)).body as CaptureList;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}captures`;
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

  it('captures, lists newest first with paging and the inbox count, and edits with expectedVersion', async () => {
    const me = await signedUp('crud');
    const first = await capture(me, '  buy milk\r\nand bread ');
    expect(first).toMatchObject({
      text: 'buy milk\nand bread',
      status: 'inbox',
      convertedKind: null,
      convertedId: null,
      version: 1,
    });
    const second = await capture(me, 'یادداشت سریع');
    const third = await capture(me, 'third');
    const page1 = await list(me, { limit: 2 });
    expect(page1.inboxCount).toBe(3);
    expect(page1.data.map((c) => c.id)).toEqual([third.id, second.id]);
    expect(page1.page.hasMore).toBe(true);
    const page2 = await list(me, { limit: 2, cursor: page1.page.nextCursor! });
    expect(page2.data.map((c) => c.id)).toEqual([first.id]);
    expect(page2.page.hasMore).toBe(false);

    const edited = (
      await as(me, 'patch', `/captures/${first.id}`)
        .send({ text: 'buy oat milk', expectedVersion: 1 })
        .expect(200)
    ).body as Capture;
    expect(edited).toMatchObject({ text: 'buy oat milk', version: 2 });
    const stale = await as(me, 'patch', `/captures/${first.id}`)
      .send({ text: 'stale', expectedVersion: 1 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
    // The same text keeps the version.
    const same = await as(me, 'patch', `/captures/${first.id}`)
      .send({ text: 'buy oat milk', expectedVersion: 2 })
      .expect(200);
    expect(same.body.version).toBe(2);
    expect((await as(me, 'get', `/captures/${first.id}`).expect(200)).body).toEqual(edited);

    // Minimal validation: blank, too long, unknown fields.
    await as(me, 'post', '/captures').send({ text: '   ' }).expect(400);
    await as(me, 'post', '/captures')
      .send({ text: 'x'.repeat(2001) })
      .expect(400);
    await as(me, 'post', '/captures').send({ text: 'x', status: 'converted' }).expect(400);
    // Writes need the CSRF token.
    await http()
      .post('/api/v1/captures')
      .set('Cookie', me.cookie)
      .set('Origin', ORIGIN)
      .send({ text: 'no csrf' })
      .expect(403);
  });

  it('converts to a task: first line → title, the rest → notes, overrides applied', async () => {
    const me = await signedUp('task');
    const c = await capture(me, 'Call the bank\nabout the new card\n\nask for the fee');
    const res = (
      await as(me, 'post', `/captures/${c.id}/convert`)
        .send({
          kind: 'task',
          expectedVersion: 1,
          overrides: { dueDate: '2026-12-05', priority: 'high' },
        })
        .expect(200)
    ).body as CaptureConversion;
    expect(res).toMatchObject({
      kind: 'task',
      entryDate: null,
      capture: { status: 'converted', convertedKind: 'task', version: 2 },
    });
    expect(res.capture.convertedId).toBe(res.targetId);
    const task = (await as(me, 'get', `/tasks/${res.targetId}`).expect(200)).body as Task;
    expect(task).toMatchObject({
      title: 'Call the bank',
      notes: 'about the new card\n\nask for the fee',
      dueDate: '2026-12-05',
      priority: 'high',
      status: 'todo',
    });
    // Converted once: a second convert, an edit or a discard is refused; the inbox is empty.
    const again = await as(me, 'post', `/captures/${c.id}/convert`)
      .send({ kind: 'journal' })
      .expect(409);
    expect(again.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'not_in_inbox', status: 'converted' },
    });
    await as(me, 'patch', `/captures/${c.id}`).send({ text: 'x', expectedVersion: 2 }).expect(409);
    await as(me, 'post', `/captures/${c.id}/discard`).send({}).expect(409);
    expect((await list(me)).inboxCount).toBe(0);
    expect((await list(me, { status: 'converted' })).data.map((x) => x.id)).toEqual([c.id]);
    expect(await db.task.count({ where: { userId: me.id } })).toBe(1);
    // A stale version converts nothing.
    const d = await capture(me, 'stale one');
    await as(me, 'patch', `/captures/${d.id}`).send({ text: 'newer', expectedVersion: 1 });
    await as(me, 'post', `/captures/${d.id}/convert`)
      .send({ kind: 'task', expectedVersion: 1 })
      .expect(409);
    expect(await db.task.count({ where: { userId: me.id } })).toBe(1);
  });

  it('converts to a journal entry on the local date, searchable with Persian normalisation', async () => {
    const me = await signedUp('journal');
    const c = await capture(me, 'كتاب خوبي خواندم\nفصل ۳');
    // Captured at 22:00 UTC on 2026-11-20 = 01:30 on 2026-11-21 in Tehran.
    await db.capture.update({
      where: { id: c.id },
      data: { createdAt: new Date('2026-11-20T22:00:00Z') },
    });
    const res = (
      await as(me, 'post', `/captures/${c.id}/convert`).send({ kind: 'journal' }).expect(200)
    ).body as CaptureConversion;
    expect(res).toMatchObject({ kind: 'journal', entryDate: '2026-11-21' });
    const entry = (await as(me, 'get', `/journal/entries/${res.targetId}`).expect(200))
      .body as JournalEntry;
    expect(entry).toMatchObject({
      entryDate: '2026-11-21',
      title: null,
      body: 'كتاب خوبي خواندم\nفصل ۳',
    });
    // Arabic ك/ي written, Persian ک/ی searched (and the other way round), Persian digit.
    const found = (await as(me, 'get', '/journal/entries').query({ q: 'کتاب خوبی' }).expect(200))
      .body as JournalEntryList;
    expect(found.data.map((e) => e.id)).toEqual([res.targetId]);
    const digit = (await as(me, 'get', '/journal/entries').query({ q: 'فصل 3' }).expect(200))
      .body as JournalEntryList;
    expect(digit.data.map((e) => e.id)).toEqual([res.targetId]);
    // An explicit entry date wins.
    const d = await capture(me, 'another');
    const dated = (
      await as(me, 'post', `/captures/${d.id}/convert`)
        .send({ kind: 'journal', overrides: { entryDate: '2026-10-01' } })
        .expect(200)
    ).body as CaptureConversion;
    expect(dated.entryDate).toBe('2026-10-01');
    await as(me, 'post', `/captures/${d.id}/convert`)
      .send({ kind: 'journal', overrides: { priority: 'high' } })
      .expect(400);
  });

  it('discards, restores and deletes; deleting keeps what a capture became', async () => {
    const me = await signedUp('discard');
    const c = await capture(me, 'maybe later');
    const discarded = (await as(me, 'post', `/captures/${c.id}/discard`).send({}).expect(200))
      .body as Capture;
    expect(discarded).toMatchObject({ status: 'discarded', version: 2 });
    expect((await list(me)).inboxCount).toBe(0);
    expect((await list(me, { status: 'discarded' })).data.map((x) => x.id)).toEqual([c.id]);
    await as(me, 'post', `/captures/${c.id}/discard`).send({}).expect(409);
    await as(me, 'post', `/captures/${c.id}/restore`).send({ expectedVersion: 1 }).expect(409);
    const restored = (
      await as(me, 'post', `/captures/${c.id}/restore`).send({ expectedVersion: 2 }).expect(200)
    ).body as Capture;
    expect(restored).toMatchObject({ status: 'inbox', version: 3 });
    await as(me, 'post', `/captures/${c.id}/restore`).send({}).expect(409);
    await as(me, 'delete', `/captures/${c.id}`).query({ expectedVersion: 1 }).expect(409);
    await as(me, 'delete', `/captures/${c.id}`).query({ expectedVersion: 3 }).expect(204);
    await as(me, 'get', `/captures/${c.id}`).expect(404);

    const t = await capture(me, 'becomes a task');
    const conv = (
      await as(me, 'post', `/captures/${t.id}/convert`).send({ kind: 'task' }).expect(200)
    ).body as CaptureConversion;
    await as(me, 'delete', `/captures/${t.id}`).expect(204);
    await as(me, 'get', `/tasks/${conv.targetId}`).expect(200);
  });

  it("answers 404 for another user's capture on every route and never leaks it", async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const c = await capture(owner, 'private capture');
    await as(other, 'get', `/captures/${c.id}`).expect(404);
    await as(other, 'patch', `/captures/${c.id}`)
      .send({ text: 'x', expectedVersion: 1 })
      .expect(404);
    await as(other, 'post', `/captures/${c.id}/convert`).send({ kind: 'task' }).expect(404);
    await as(other, 'post', `/captures/${c.id}/discard`).send({}).expect(404);
    await as(other, 'post', `/captures/${c.id}/restore`).send({}).expect(404);
    await as(other, 'delete', `/captures/${c.id}`).expect(404);
    await as(other, 'get', '/captures/not-a-uuid').expect(400);
    expect((await list(other)).data).toEqual([]);
    expect((await as(owner, 'get', `/captures/${c.id}`).expect(200)).body.version).toBe(1);
    await http().get('/api/v1/captures').expect(401);
  });

  it('caps the inbox and enforces the CHECKs in the database', async () => {
    const me = await signedUp('cap');
    await db.capture.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({ userId: me.id, text: `n${i}` })),
    });
    const full = await as(me, 'post', '/captures').send({ text: 'one too many' }).expect(409);
    expect(full.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'inbox_limit', limit: 500 },
    });
    await expect(db.capture.create({ data: { userId: me.id, text: '' } })).rejects.toThrow();
    await expect(
      db.capture.create({ data: { userId: me.id, text: 'x', status: 'converted' } }),
    ).rejects.toThrow();
    await expect(
      db.capture.create({ data: { userId: me.id, text: 'x', convertedKind: 'task' } }),
    ).rejects.toThrow();
  });

  it('exports every capture (any status) in the captures section', async () => {
    const me = await signedUp('export');
    const a = await capture(me, 'exported note');
    const b = await capture(me, 'converted note');
    await as(me, 'post', `/captures/${b.id}/convert`).send({ kind: 'task' }).expect(200);
    const { CapturesDataExportContributor } = await import('../src/modules/captures/index.js');
    const contributor = app.get(CapturesDataExportContributor);
    expect(contributor.tables).toEqual({ captures: 'included' });
    const section = (await contributor.collect(db as never, me.id)) as { captures: Capture[] };
    expect(section.captures.map((c) => [c.id, c.text, c.status])).toEqual([
      [a.id, 'exported note', 'inbox'],
      [b.id, 'converted note', 'converted'],
    ]);
  });
});
