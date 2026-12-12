import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type {
  JournalCalendar,
  JournalEntry,
  JournalEntryList,
  JournalTagList,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P5-03, ADR-0051): the journal through the whole app on a real PostgreSQL +
// Redis — entries with tags and mood, expectedVersion on edits (offline conflicts), Persian-aware
// prefix search (Arabic ي/ك vs Persian ی/ک, ZWNJ, Persian digits, diacritics), English prefix
// search without stemming, filters combined (tag + date range + mood), paging, the calendar
// counts, tags (rename / delete / caps), owner scoping (404), the export and the CHECKs.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZWNJ = '\u200C';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('journal (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `journal.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'fa', timezone: 'Asia/Tehran' })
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
  const write = async (who: Signed, body: Record<string, unknown>) =>
    (
      await as(who, 'post', '/journal/entries')
        .send({ entryDate: '2026-11-20', ...body })
        .expect(201)
    ).body as JournalEntry;
  const search = async (who: Signed, query: Record<string, string | number>) =>
    (await as(who, 'get', '/journal/entries').query(query).expect(200)).body as JournalEntryList;
  const titles = (list: JournalEntryList) => list.data.map((e) => e.title);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}journal`;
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

  it('writes, reads, edits with expectedVersion and deletes an entry', async () => {
    const me = await signedUp('crud');
    const created = await write(me, {
      title: '  Morning pages ',
      body: 'Woke up early.\r\nWrote three pages.',
      mood: 4,
      tags: ['Writing', 'writing', 'Morning'],
    });
    expect(created).toMatchObject({
      entryDate: '2026-11-20',
      title: 'Morning pages',
      body: 'Woke up early.\nWrote three pages.',
      mood: 4,
      version: 1,
    });
    expect(created.tags.map((t) => t.name)).toEqual(['Morning', 'Writing']);
    expect((await as(me, 'get', `/journal/entries/${created.id}`).expect(200)).body).toEqual(
      created,
    );

    // A no-op edit keeps the version; a real edit bumps it.
    const same = (
      await as(me, 'patch', `/journal/entries/${created.id}`)
        .send({ expectedVersion: 1, mood: 4, tags: ['writing', 'morning'] })
        .expect(200)
    ).body as JournalEntry;
    expect(same.version).toBe(1);
    const edited = (
      await as(me, 'patch', `/journal/entries/${created.id}`)
        .send({ expectedVersion: 1, body: 'Rewritten.', mood: null, tags: ['Calm'], title: '' })
        .expect(200)
    ).body as JournalEntry;
    expect(edited).toMatchObject({ version: 2, body: 'Rewritten.', mood: null, title: null });
    expect(edited.tags.map((t) => t.name)).toEqual(['Calm']);

    // A stale (offline) edit never overwrites the newer one.
    const stale = await as(me, 'patch', `/journal/entries/${created.id}`)
      .send({ expectedVersion: 1, body: 'Offline text' })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
    await as(me, 'patch', `/journal/entries/${created.id}`).send({ body: 'x' }).expect(400);
    expect((await db.journalEntry.findUniqueOrThrow({ where: { id: created.id } })).body).toBe(
      'Rewritten.',
    );

    await as(me, 'delete', `/journal/entries/${created.id}?expectedVersion=1`).expect(409);
    await as(me, 'delete', `/journal/entries/${created.id}?expectedVersion=2`).expect(204);
    await as(me, 'get', `/journal/entries/${created.id}`).expect(404);
    // Tags outlive their entries.
    const tags = (await as(me, 'get', '/journal/tags').expect(200)).body as JournalTagList;
    expect(tags.data.map((t) => [t.name, t.entryCount])).toEqual([
      ['Calm', 0],
      ['Morning', 0],
      ['Writing', 0],
    ]);
  });

  it('searches Persian text across Arabic / Persian letters, ZWNJ, digits and diacritics', async () => {
    const me = await signedUp('fa');
    await write(me, {
      title: 'کتاب‌خوانی',
      body: `امروز با علی به کتاب${ZWNJ}خانه رفتم و می${ZWNJ}خواندم.`,
    });
    await write(me, { title: 'سال نو', body: 'سال ۱۴۰۵ را با امید شروع کردم.' });
    await write(me, { title: 'تمرین', body: 'كِتَابٌ عربي را مرور كردم.' });
    await write(me, { title: 'English', body: 'Running every morning helps me think.' });

    // Arabic ي / ك in the query find Persian ی / ک in the text, and the other way round.
    expect(titles(await search(me, { q: 'علي' }))).toEqual(['کتاب‌خوانی']);
    expect(titles(await search(me, { q: 'عربی' }))).toEqual(['تمرین']);
    expect(titles(await search(me, { q: 'كتاب' })).sort()).toEqual(['تمرین', 'کتاب‌خوانی'].sort());
    // ZWNJ: the joined word and each part match; a query typed without the ZWNJ matches too.
    expect(titles(await search(me, { q: 'کتابخانه' }))).toEqual(['کتاب‌خوانی']);
    expect(titles(await search(me, { q: `کتاب${ZWNJ}خانه` }))).toEqual(['کتاب‌خوانی']);
    expect(titles(await search(me, { q: 'خواندم' }))).toEqual(['کتاب‌خوانی']);
    // Persian digits in the text, ASCII or Persian digits in the query.
    expect(titles(await search(me, { q: '1405' }))).toEqual(['سال نو']);
    expect(titles(await search(me, { q: '۱۴۰' }))).toEqual(['سال نو']);
    // Every word must match (AND), each as a prefix; no stemming.
    expect(titles(await search(me, { q: 'سال امید' }))).toEqual(['سال نو']);
    expect(titles(await search(me, { q: 'سال کتاب' }))).toEqual([]);
    expect(titles(await search(me, { q: 'run' }))).toEqual(['English']);
    expect(titles(await search(me, { q: 'RUNNING MORN' }))).toEqual(['English']);
    expect(titles(await search(me, { q: 'runs' }))).toEqual([]);
    expect(titles(await search(me, { q: 'ning' }))).toEqual([]);
    // Punctuation-only queries do not filter; quotes and tsquery syntax are inert.
    expect((await search(me, { q: '!!!' })).data).toHaveLength(4);
    expect(titles(await search(me, { q: "run' & !:* |" }))).toEqual(['English']);
    // Highlights point into the original text.
    const [hit] = (await search(me, { q: 'علي' })).data;
    const r = hit!.snippet.ranges[0]!;
    expect(hit!.snippet.text.slice(r.start, r.end)).toBe('علی');
    const [titled] = (await search(me, { q: 'كتاب' })).data.filter((e) => e.title === 'کتاب‌خوانی');
    expect(titled!.titleRanges).toEqual([{ start: 0, end: 4 }]);
  });

  it('combines tag, date range and mood filters with the search, and pages', async () => {
    const me = await signedUp('filters');
    const a = await write(me, {
      entryDate: '2026-10-01',
      body: 'trip planning',
      tags: ['Travel'],
      mood: 5,
    });
    await write(me, { entryDate: '2026-10-15', body: 'trip to Tabriz', tags: ['travel'], mood: 3 });
    await write(me, { entryDate: '2026-11-02', body: 'trip home', tags: ['Family'], mood: 5 });
    await write(me, { entryDate: '2026-11-03', body: 'quiet day' });
    const travel = a.tags[0]!.id;

    const tagged = await search(me, {
      tag: travel,
      q: 'trip',
      from: '2026-10-01',
      to: '2026-10-31',
    });
    expect(tagged.data.map((e) => e.entryDate)).toEqual(['2026-10-15', '2026-10-01']);
    expect((await search(me, { tag: travel, mood: 5 })).data.map((e) => e.id)).toEqual([a.id]);
    expect((await search(me, { q: 'trip', from: '2026-11-01' })).data).toHaveLength(1);
    await as(me, 'get', '/journal/entries?from=2026-11-02&to=2026-11-01').expect(400);
    await as(me, 'get', '/journal/entries?mood=6').expect(400);

    // Several entries on one day; keyset pages never repeat or skip.
    for (let i = 0; i < 5; i += 1) await write(me, { entryDate: '2026-11-03', body: `note ${i}` });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: JournalEntryList = await search(me, { limit: 3, ...(cursor ? { cursor } : {}) });
      seen.push(...page.data.map((e) => e.id));
      cursor = page.page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9);
    await as(me, 'get', '/journal/entries?cursor=bad!').expect(400);

    const calendar = (
      await as(me, 'get', '/journal/calendar?from=2026-10-01&to=2026-11-30').expect(200)
    ).body as JournalCalendar;
    expect(calendar.days).toEqual([
      { date: '2026-10-01', count: 1 },
      { date: '2026-10-15', count: 1 },
      { date: '2026-11-02', count: 1 },
      { date: '2026-11-03', count: 6 },
    ]);
    await as(me, 'get', '/journal/calendar?from=2026-01-01&to=2026-12-31').expect(400);
  });

  it('renames and deletes tags; refuses a taken name', async () => {
    const me = await signedUp('tags');
    const entry = await write(me, { body: 'x', tags: ['Work', 'Ideas'] });
    const [ideas, work] = entry.tags;
    const renamed = await as(me, 'patch', `/journal/tags/${work!.id}`)
      .send({ name: 'کار' })
      .expect(200);
    expect(renamed.body).toMatchObject({ name: 'کار', entryCount: 1 });
    const taken = await as(me, 'patch', `/journal/tags/${work!.id}`)
      .send({ name: 'IDEAS' })
      .expect(409);
    expect(taken.body.error.code).toBe('TAG_NAME_TAKEN');
    await as(me, 'delete', `/journal/tags/${ideas!.id}`).expect(204);
    const after = (await as(me, 'get', `/journal/entries/${entry.id}`).expect(200))
      .body as JournalEntry;
    expect(after.tags.map((t) => t.name)).toEqual(['کار']);
    expect(after.version).toBe(entry.version);
  });

  it('keeps every entry and tag private to its owner (404) and exports them', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const entry = await write(owner, { title: 'secret', body: 'private', tags: ['Mine'] });
    await as(other, 'get', `/journal/entries/${entry.id}`).expect(404);
    await as(other, 'patch', `/journal/entries/${entry.id}`)
      .send({ expectedVersion: 1, body: 'hacked' })
      .expect(404);
    await as(other, 'delete', `/journal/entries/${entry.id}`).expect(404);
    await as(other, 'patch', `/journal/tags/${entry.tags[0]!.id}`).send({ name: 'x' }).expect(404);
    await as(other, 'delete', `/journal/tags/${entry.tags[0]!.id}`).expect(404);
    expect((await search(other, { q: 'secret' })).data).toEqual([]);
    expect((await search(other, { tag: entry.tags[0]!.id })).data).toEqual([]);
    expect(
      (
        (await as(other, 'get', '/journal/calendar?from=2026-11-01&to=2026-11-30').expect(200))
          .body as JournalCalendar
      ).days,
    ).toEqual([]);
    await http().get('/api/v1/journal/entries').expect(401);

    const exported = await as(owner, 'post', '/account/export').send().expect(200);
    const section = exported.body.sections.journal;
    expect(section.entries).toHaveLength(1);
    expect(section.entries[0]).toMatchObject({ id: entry.id, title: 'secret', body: 'private' });
    expect(section.entries[0]).not.toHaveProperty('searchText');
    expect(section.tags.map((t: { name: string }) => t.name)).toEqual(['Mine']);
  });

  it('enforces the limits in the database too', async () => {
    const me = await signedUp('checks');
    const entry = await write(me, { body: 'x' });
    await expect(
      db.journalEntry.update({ where: { id: entry.id }, data: { mood: 9 } }),
    ).rejects.toThrow();
    await expect(
      db.journalEntry.update({ where: { id: entry.id }, data: { body: 'x'.repeat(20_001) } }),
    ).rejects.toThrow();
    await as(me, 'post', '/journal/entries')
      .send({ entryDate: '2026-11-20', body: 'x'.repeat(20_001) })
      .expect(400);
    // The search expression of the service matches the GIN index (the planner can use it).
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN SELECT e.id FROM journal_entries e WHERE array_to_tsvector(array_remove(string_to_array(e.search_text, ' '), '')) @@ $1::tsquery`,
        "'run':*",
      );
    });
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain('journal_entries_search_idx');
    const tags = Array.from({ length: 21 }, (_, i) => `t${i}`);
    await as(me, 'post', '/journal/entries').send({ entryDate: '2026-11-20', tags }).expect(400);
  });
});
