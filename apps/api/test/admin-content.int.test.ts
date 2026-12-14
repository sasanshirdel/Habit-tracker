import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-10 part 1, ADR-0097): help content administration through the whole app
// on a real PostgreSQL and Redis — the seeded defaults served to customers, draft → publish with
// the change visible to customers on their next request (the shared cache is invalidated), drafts
// never visible, rollback to an archived version, unpublish, stale-draft refusal, sanitization
// (markup refused by the API and by the database CHECK), both languages required, idempotent
// request keys, audit before / after, permission refusals per role and a customer session refused
// on the admin API (401).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5d).toString('base64');
const DRAFT_SENTINEL = 'DRAFT-ONLY-sentinel-4b1d';
const ROLES = [
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
] as const;

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.71.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

interface AdminSession {
  token: string;
  csrf: string;
}

interface Customer {
  id: string;
  cookie: string;
  csrf: string;
}

interface HelpItem {
  kind: string;
  slug: string;
  title: string;
  body: string;
  version: number;
}

const draft = (label: string, over: Record<string, unknown> = {}) => ({
  titleEn: `How to ${label}`,
  titleFa: `چطور ${label}`,
  bodyEn: `Steps for ${label}:\n\n- one\n- **two**`,
  bodyFa: `مراحل ${label}`,
  sortOrder: 5,
  ...over,
});

describe('admin help content (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  let reader: Customer;
  const http = () => request(app.getHttpServer());
  const sessions = new Map<AdminRole, AdminSession>();

  function admin(method: 'get' | 'put' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function rotated(res: request.Response): AdminSession {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole): Promise<AdminSession> {
    const email = `content.${role}.${Date.now()}.${++seq}@example.test`;
    await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
    });
    const login = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const pre = rotated(login);
    const begun = await admin('post', '/admin/mfa/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await admin('post', '/admin/mfa/totp/enrolment/confirm', pre)
      .send({ code: hotp(secret, totpStep(Date.now())) })
      .expect(200);
    return rotated(res);
  }

  const as = (role: AdminRole) => sessions.get(role)!;

  async function signedUp(label: string): Promise<Customer> {
    const email = `content-admin.customer.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }

  async function help(locale: 'en' | 'fa' = 'en'): Promise<HelpItem[]> {
    const res = await http()
      .get(`/api/v1/help?locale=${locale}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', reader.cookie)
      .set('Origin', WEB_ORIGIN)
      .expect(200);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    expect(res.body.locale).toBe(locale);
    return res.body.items as HelpItem[];
  }

  const auditOf = (action: string, attemptId: string) =>
    db.$queryRaw<
      {
        outcome: string;
        actor_admin_id: string | null;
        target_type: string | null;
        target_id: string | null;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
        details: Record<string, unknown>;
      }[]
    >`SELECT outcome, actor_admin_id, target_type, target_id, before, after, details
        FROM admin_audit_events
       WHERE action = ${action} AND details ->> 'attemptId' = ${attemptId} ORDER BY seq`;

  async function createEntry(
    role: AdminRole,
    slug: string,
    over: Record<string, unknown> = {},
  ): Promise<{ id: string; draftVersion: number }> {
    const res = await admin('post', '/admin/content/entries', as(role))
      .send({ kind: 'help_article', slug, draft: draft(slug), requestKey: randomUUID(), ...over })
      .expect(200);
    return { id: res.body.entry.id as string, draftVersion: res.body.entry.draftVersion as number };
  }

  const publishBody = (version: number, over: Record<string, unknown> = {}) => ({
    version,
    reason: 'Publish the reviewed help text',
    requestKey: randomUUID(),
    ...over,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}admincontent`;
    process.env.SYSTEM_CACHE_PREFIX = `${keyPrefix}admincontent-sys`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    app = await createApp(AppModule, {
      logger: new JsonLogger({
        service: 'api',
        level: 'error',
        format: 'json',
        includeErrorMessages: false,
        write: () => undefined,
      }),
    });
    await app.init();
    await awaitAppReady(app);
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    for (const role of ROLES) sessions.set(role, await createAdmin(role));
    reader = await signedUp('reader');
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    await db?.$disconnect();
    for (const key of [
      'SYSTEM_CACHE_PREFIX',
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
  });

  describe('access', () => {
    it('a customer session never reaches the admin content API (401); /help needs a session', async () => {
      const id = randomUUID();
      for (const [method, path] of [
        ['get', '/admin/content/entries'],
        ['get', `/admin/content/entries/${id}`],
        ['post', '/admin/content/entries'],
        ['put', `/admin/content/entries/${id}/draft`],
        ['post', `/admin/content/entries/${id}/draft/discard`],
        ['post', `/admin/content/entries/${id}/publish`],
        ['post', `/admin/content/entries/${id}/rollback`],
        ['post', `/admin/content/entries/${id}/unpublish`],
      ] as const) {
        const agent = http();
        const res = await agent[method](`/api/v1${path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', reader.cookie)
          .set('X-CSRF-Token', reader.csrf)
          .send({});
        expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
          path,
          status: 401,
          code: 'UNAUTHENTICATED',
        });
      }
      await http().get('/api/v1/help').set('X-Forwarded-For', freshIp()).expect(401);
    });

    it('reads: every role but Billing Admin; writes and publish: Owner, Super Admin, Content Admin', async () => {
      const readable: Record<string, number> = {};
      for (const role of ROLES) {
        readable[role] = (await admin('get', '/admin/content/entries', as(role))).status;
      }
      expect(readable).toEqual({
        owner: 200,
        super_admin: 200,
        billing_admin: 403,
        support_admin: 200,
        content_admin: 200,
        read_only_analyst: 200,
      });

      const { id, draftVersion } = await createEntry('content_admin', `perm-${Date.now()}`);
      for (const role of ['billing_admin', 'support_admin', 'read_only_analyst'] as const) {
        const create = await admin('post', '/admin/content/entries', as(role)).send({
          kind: 'faq',
          slug: `denied-${role.replace(/_/g, '-')}-${Date.now()}`,
          draft: draft('x'),
          requestKey: randomUUID(),
        });
        expect({ role, status: create.status, code: create.body.error?.code }).toEqual({
          role,
          status: 403,
          code: 'ADMIN_PERMISSION_DENIED',
        });
        await admin('put', `/admin/content/entries/${id}/draft`, as(role))
          .send({ draft: draft('x'), requestKey: randomUUID() })
          .expect(403);
        await admin('post', `/admin/content/entries/${id}/publish`, as(role))
          .send(publishBody(draftVersion))
          .expect(403);
      }
      // The refusal is audited (authorization layer).
      const denied = await db.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM admin_audit_events
         WHERE action = 'admin.access.denied' AND details ->> 'permission' = 'content.publish'`;
      expect(Number(denied[0]?.n ?? 0n)).toBeGreaterThanOrEqual(3);
      // Super Admin and Owner may publish.
      await admin('post', `/admin/content/entries/${id}/publish`, as('super_admin'))
        .send(publishBody(draftVersion))
        .expect(200);
      await admin('post', `/admin/content/entries/${id}/unpublish`, as('owner'))
        .send({ reason: 'Not ready for customers', requestKey: randomUUID() })
        .expect(200);
    });
  });

  describe('customer view', () => {
    it('serves the seeded landing-page FAQ in both languages', async () => {
      const en = await help('en');
      const fa = await help('fa');
      const seeded = (items: HelpItem[]) =>
        items.filter((i) => i.kind === 'faq' && i.slug === 'missed-a-day');
      expect(seeded(en)).toEqual([
        expect.objectContaining({ title: 'What happens if I miss a day?', version: 1 }),
      ]);
      expect(seeded(fa)).toEqual([
        expect.objectContaining({ title: 'اگر یک روز جا بماند چه می‌شود؟', version: 1 }),
      ]);
      expect(en.filter((i) => i.kind === 'faq').length).toBeGreaterThanOrEqual(6);
      await http()
        .get('/api/v1/help?locale=de')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', reader.cookie)
        .expect(400);
    });
  });

  describe('publish flow', () => {
    it('draft → publish → new draft → publish → rollback → unpublish, visible to customers at once', async () => {
      const slug = `flow-${Date.now()}`;
      const shown = async (locale: 'en' | 'fa' = 'en') =>
        (await help(locale)).find((i) => i.slug === slug) ?? null;

      // Prime the shared cache, then create a draft: customers do not see it.
      await help();
      const created = await createEntry('content_admin', slug, {
        draft: draft(slug, { bodyEn: `First text ${DRAFT_SENTINEL}` }),
      });
      expect(created.draftVersion).toBe(1);
      expect(await shown()).toBeNull();

      // Publish version 1: visible at once in both languages (cache invalidated).
      const p1 = randomUUID();
      const published = await admin(
        'post',
        `/admin/content/entries/${created.id}/publish`,
        as('content_admin'),
      )
        .send(publishBody(1, { requestKey: p1 }))
        .expect(200);
      expect(published.body).toMatchObject({
        changed: true,
        entry: { publishedVersion: 1, draftVersion: null },
      });
      expect(await shown()).toMatchObject({ version: 1, title: `How to ${slug}` });
      expect(await shown('fa')).toMatchObject({ version: 1, title: `چطور ${slug}` });

      // A new draft (version 2) is invisible until published; the stale version is refused.
      await admin('put', `/admin/content/entries/${created.id}/draft`, as('content_admin'))
        .send({ draft: draft(slug, { titleEn: 'Second title' }), requestKey: randomUUID() })
        .expect(200);
      const edited = await admin(
        'put',
        `/admin/content/entries/${created.id}/draft`,
        as('content_admin'),
      )
        .send({ draft: draft(slug, { titleEn: 'Second title, edited' }), requestKey: randomUUID() })
        .expect(200);
      expect(edited.body.entry).toMatchObject({ publishedVersion: 1, draftVersion: 2 });
      expect(await shown()).toMatchObject({ version: 1, title: `How to ${slug}` });
      const stale = await admin(
        'post',
        `/admin/content/entries/${created.id}/publish`,
        as('content_admin'),
      )
        .send(publishBody(1))
        .expect(409);
      expect(stale.body.error.code).toBe('CONFLICT');
      await admin('post', `/admin/content/entries/${created.id}/publish`, as('content_admin'))
        .send(publishBody(2))
        .expect(200);
      expect(await shown()).toMatchObject({ version: 2, title: 'Second title, edited' });

      // Rollback to the archived version 1, as it was.
      const rb = randomUUID();
      const rolled = await admin(
        'post',
        `/admin/content/entries/${created.id}/rollback`,
        as('content_admin'),
      )
        .send(publishBody(1, { requestKey: rb, reason: 'Roll back the new wording' }))
        .expect(200);
      expect(rolled.body.entry).toMatchObject({ publishedVersion: 1, draftVersion: null });
      expect(rolled.body.entry.versions.map((v: { status: string }) => v.status)).toEqual([
        'archived',
        'published',
      ]);
      expect(await shown()).toMatchObject({ version: 1, title: `How to ${slug}` });
      await admin('post', `/admin/content/entries/${created.id}/rollback`, as('content_admin'))
        .send(publishBody(1))
        .expect(409); // already published
      await admin('post', `/admin/content/entries/${created.id}/rollback`, as('content_admin'))
        .send(publishBody(9))
        .expect(404);
      const rolledAudit = await auditOf('admin.content.rolled_back', rb);
      expect(rolledAudit).toHaveLength(1);
      expect(rolledAudit[0]).toMatchObject({
        outcome: 'success',
        target_type: 'content_entry',
        target_id: created.id,
        before: { publishedVersion: 2, publishedTitle: 'Second title, edited' },
        after: { publishedVersion: 1, publishedTitle: `How to ${slug}` },
        details: { reason: 'Roll back the new wording', version: 1, actorRole: 'content_admin' },
      });

      // Unpublish hides it; a second unpublish is refused.
      await admin('post', `/admin/content/entries/${created.id}/unpublish`, as('content_admin'))
        .send({ reason: 'Outdated', requestKey: randomUUID() })
        .expect(200);
      expect(await shown()).toBeNull();
      await admin('post', `/admin/content/entries/${created.id}/unpublish`, as('content_admin'))
        .send({ reason: 'Outdated', requestKey: randomUUID() })
        .expect(409);

      // Drafts never reached a customer.
      expect(JSON.stringify(await help())).not.toContain(DRAFT_SENTINEL);

      // The publish of version 1 was audited once with before / after.
      const publishAudit = await auditOf('admin.content.published', p1);
      expect(publishAudit).toHaveLength(1);
      expect(publishAudit[0]).toMatchObject({
        before: { publishedVersion: null, draftVersion: 1 },
        after: { publishedVersion: 1, draftVersion: null },
      });
      expect(JSON.stringify(publishAudit[0])).not.toContain(DRAFT_SENTINEL);
    });

    it('discard a draft; the full entry shows every version for the preview', async () => {
      const { id } = await createEntry('owner', `discard-${Date.now()}`);
      const view = await admin(
        'get',
        `/admin/content/entries/${id}`,
        as('read_only_analyst'),
      ).expect(200);
      expect(view.body.versions).toEqual([
        expect.objectContaining({ version: 1, status: 'draft', titleFa: expect.any(String) }),
      ]);
      await admin('post', `/admin/content/entries/${id}/draft/discard`, as('content_admin'))
        .send({ requestKey: randomUUID() })
        .expect(200);
      await admin('post', `/admin/content/entries/${id}/draft/discard`, as('content_admin'))
        .send({ requestKey: randomUUID() })
        .expect(409);
      await admin('post', `/admin/content/entries/${id}/publish`, as('content_admin'))
        .send(publishBody(1))
        .expect(409);
      await admin('get', `/admin/content/entries/${randomUUID()}`, as('owner')).expect(404);
    });
  });

  describe('idempotency', () => {
    it('a retried request key changes nothing and writes one audit record', async () => {
      const slug = `retry-${Date.now()}`;
      const key = randomUUID();
      const body = { kind: 'faq', slug, draft: draft(slug), requestKey: key };
      const first = await admin('post', '/admin/content/entries', as('content_admin'))
        .send(body)
        .expect(200);
      const again = await admin('post', '/admin/content/entries', as('content_admin'))
        .send(body)
        .expect(200);
      expect(first.body.changed).toBe(true);
      expect(again.body).toMatchObject({ changed: false, entry: { id: first.body.entry.id } });
      expect(await auditOf('admin.content.entry_created', key)).toHaveLength(1);

      const id = first.body.entry.id as string;
      const pk = randomUUID();
      await admin('post', `/admin/content/entries/${id}/publish`, as('content_admin'))
        .send(publishBody(1, { requestKey: pk }))
        .expect(200);
      const replay = await admin(
        'post',
        `/admin/content/entries/${id}/publish`,
        as('content_admin'),
      )
        .send(publishBody(1, { requestKey: pk }))
        .expect(200);
      expect(replay.body).toMatchObject({ changed: false, entry: { publishedVersion: 1 } });
      expect(await auditOf('admin.content.published', pk)).toHaveLength(1);

      // The same slug with a new key is a conflict, audited as refused.
      const dup = randomUUID();
      await admin('post', '/admin/content/entries', as('content_admin'))
        .send({ ...body, requestKey: dup })
        .expect(409);
      expect(await auditOf('admin.content.entry_created', dup)).toEqual([
        expect.objectContaining({
          outcome: 'refused',
          details: expect.objectContaining({ refusal: 'slug_taken' }),
        }),
      ]);
    });
  });

  describe('sanitization', () => {
    it('refuses markup, missing languages and unknown fields; the database refuses markup too', async () => {
      const slug = `xss-${Date.now()}`;
      for (const bad of [
        draft(slug, { bodyEn: '<script>alert(1)</script>' }),
        draft(slug, { titleFa: '<img src=x onerror=alert(1)>' }),
        draft(slug, { bodyFa: 'ok <!-- hidden -->' }),
        draft(slug, { titleEn: '   ' }),
        draft(slug, { bodyFa: undefined }),
        draft(slug, { html: '<b>x</b>' }),
      ]) {
        const res = await admin('post', '/admin/content/entries', as('content_admin'))
          .send({ kind: 'faq', slug, draft: bad, requestKey: randomUUID() })
          .expect(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      await admin('post', '/admin/content/entries', as('content_admin'))
        .send({ kind: 'faq', slug: 'Not A Slug', draft: draft(slug), requestKey: randomUUID() })
        .expect(400);
      await admin('post', '/admin/content/entries', as('content_admin'))
        .send({ kind: 'banner', slug, draft: draft(slug), requestKey: randomUUID() })
        .expect(400);
      // Plain comparisons are fine and stored normalised.
      const ok = await admin('post', '/admin/content/entries', as('content_admin'))
        .send({
          kind: 'faq',
          slug,
          draft: draft(slug, { bodyEn: 'Under < 2 hours\r\n\r\n\r\n- a  ' }),
          requestKey: randomUUID(),
        })
        .expect(200);
      expect(ok.body.entry.versions[0].bodyEn).toBe('Under < 2 hours\n\n- a');

      // A direct write cannot store markup either (CHECK).
      await expect(
        db.contentVersion.update({
          where: { entryId_version: { entryId: ok.body.entry.id as string, version: 1 } },
          data: { bodyFa: '<script>x</script>' },
        }),
      ).rejects.toThrow();
    });
  });
});
