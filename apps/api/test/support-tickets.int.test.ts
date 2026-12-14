import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-11 part 1, ADR-0098): support tickets through the whole app on a real
// PostgreSQL and Redis — a customer opens a ticket, lists and reads only their own (another
// customer gets 404), replies; plain-text rules (markup refused by the API and by the database
// CHECK); request-key replay; the `support-ticket` rate limit; the admin queue with status filter,
// masked e-mail unless `users.email.read`, audited reads and writes (in their transaction, never
// the message text), reply → pending → the customer sees `support` with no staff identity, status
// changes, closed tickets refusing replies on both sides, assign to me / nobody, permission
// refusals per role and a customer session refused on the admin API (401); the data export.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5e).toString('base64');
const SECRET_TEXT = 'MESSAGE-TEXT-sentinel-77c1';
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
  return `100.72.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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
  id: string;
}

interface Customer {
  id: string;
  email: string;
  cookie: string;
  csrf: string;
}

describe('support tickets (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const sessions = new Map<AdminRole, AdminSession>();

  function admin(method: 'get' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function customer(method: 'get' | 'post', path: string, c: Customer, ip = freshIp()) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', ip)
      .set('Origin', WEB_ORIGIN)
      .set('Cookie', c.cookie);
    if (method !== 'get') req = req.set('X-CSRF-Token', c.csrf);
    return req;
  }

  function rotated(res: request.Response): { token: string; csrf: string } {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole): Promise<AdminSession> {
    const email = `support.${role}.${Date.now()}.${++seq}@example.test`;
    const identity = await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    const login = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const pre = { ...rotated(login), id: identity.id };
    const begun = await admin('post', '/admin/mfa/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await admin('post', '/admin/mfa/totp/enrolment/confirm', pre)
      .send({ code: hotp(secret, totpStep(Date.now())) })
      .expect(200);
    return { ...rotated(res), id: identity.id };
  }

  const as = (role: AdminRole) => sessions.get(role)!;

  async function signedUp(label: string): Promise<Customer> {
    const email = `support.customer.${label}.${Date.now()}.${++seq}@example.test`;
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
    return { id, email, cookie, csrf: res.body.csrfToken as string };
  }

  const ticketBody = (over: Record<string, unknown> = {}) => ({
    category: 'bug',
    subject: 'My streak reset',
    message: `It reset yesterday.\n\n${SECRET_TEXT}`,
    requestKey: randomUUID(),
    ...over,
  });

  const auditRows = (action: string, ticketId: string) =>
    db.$queryRaw<
      {
        outcome: string;
        actor_admin_id: string | null;
        target_type: string | null;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
        details: Record<string, unknown>;
      }[]
    >`SELECT outcome, actor_admin_id, target_type, before, after, details
        FROM admin_audit_events
       WHERE action = ${action} AND target_id = ${ticketId} ORDER BY seq`;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}support`;
    process.env.SYSTEM_CACHE_PREFIX = `${keyPrefix}support-sys`;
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
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await app?.close();
  });

  describe('customer side', () => {
    it('opens, lists, reads and replies; never another customer’s ticket', async () => {
      const me = await signedUp('owner');
      const other = await signedUp('other');
      const body = ticketBody({ subject: '  My   streak reset ' });
      const created = await customer('post', '/support/tickets', me).send(body).expect(201);
      expect(created.body).toMatchObject({
        category: 'bug',
        subject: 'My streak reset',
        status: 'open',
        messages: [{ author: 'user', body: `It reset yesterday.\n\n${SECRET_TEXT}` }],
      });
      const id = created.body.id as string;

      // Replay with the same key: the same ticket, nothing new.
      const again = await customer('post', '/support/tickets', me).send(body).expect(201);
      expect(again.body.id).toBe(id);
      expect(await db.supportTicket.count({ where: { userId: me.id } })).toBe(1);
      // The same key by another customer: refused, nothing revealed.
      const reused = await customer('post', '/support/tickets', other).send(body).expect(409);
      expect(reused.body.error.code).toBe('CONFLICT');
      expect(JSON.stringify(reused.body)).not.toContain(id);

      const mine = await customer('get', '/support/tickets', me).expect(200);
      expect(mine.body.items.map((t: { id: string }) => t.id)).toEqual([id]);
      const theirs = await customer('get', '/support/tickets', other).expect(200);
      expect(theirs.body.items).toEqual([]);

      // Another customer: 404 exactly like a missing ticket, for reads and replies.
      const foreign = await customer('get', `/support/tickets/${id}`, other).expect(404);
      expect(foreign.body.error.code).toBe('NOT_FOUND');
      await customer('get', `/support/tickets/${randomUUID()}`, other).expect(404);
      await customer('post', `/support/tickets/${id}/messages`, other)
        .send({ message: 'Let me in', requestKey: randomUUID() })
        .expect(404);
      expect(await db.supportMessage.count({ where: { ticketId: id } })).toBe(1);

      const replyKey = randomUUID();
      const replied = await customer('post', `/support/tickets/${id}/messages`, me)
        .send({ message: 'More detail', requestKey: replyKey })
        .expect(201);
      expect(replied.body.messages.map((m: { body: string }) => m.body)).toEqual([
        `It reset yesterday.\n\n${SECRET_TEXT}`,
        'More detail',
      ]);
      await customer('post', `/support/tickets/${id}/messages`, me)
        .send({ message: 'More detail', requestKey: replyKey })
        .expect(201);
      expect(await db.supportMessage.count({ where: { ticketId: id } })).toBe(2);
    });

    it('refuses markup, control and bidi characters, bad categories and oversized text', async () => {
      const me = await signedUp('rules');
      // Opening counts against the `support-ticket` class (5 per hour) before validation runs, so
      // four refused opens, one accepted, then the message rules through replies.
      for (const bad of [
        { subject: '<img src=x onerror=alert(1)>' },
        { category: 'legal' },
        { subject: 'x'.repeat(161) },
        { requestKey: 'not-a-uuid' },
      ]) {
        const res = await customer('post', '/support/tickets', me)
          .send(ticketBody(bad))
          .expect(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      expect(await db.supportTicket.count({ where: { userId: me.id } })).toBe(0);
      const ok = await customer('post', '/support/tickets', me).send(ticketBody()).expect(201);
      for (const message of [
        '<script>alert(1)</script>',
        'a\u202Eb',
        'a\u0000b',
        'x'.repeat(4001),
      ]) {
        const res = await customer('post', `/support/tickets/${ok.body.id}/messages`, me)
          .send({ message, requestKey: randomUUID() })
          .expect(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
      expect(await db.supportMessage.count({ where: { userId: me.id } })).toBe(1);
      // The database refuses markup even on a direct write.
      await expect(
        db.supportTicket.create({
          data: { userId: me.id, category: 'bug', subject: '<b>x</b>', requestKey: randomUUID() },
        }),
      ).rejects.toThrow();
    });

    it('needs a session and the CSRF token', async () => {
      await http().get('/api/v1/support/tickets').set('X-Forwarded-For', freshIp()).expect(401);
      const me = await signedUp('csrf');
      const res = await http()
        .post('/api/v1/support/tickets')
        .set('X-Forwarded-For', freshIp())
        .set('Origin', WEB_ORIGIN)
        .set('Cookie', me.cookie)
        .send(ticketBody())
        .expect(403);
      expect(res.body.error.code).toBe('CSRF_FAILED');
    });

    it('rate-limits opening tickets (5 per hour per user)', async () => {
      const me = await signedUp('limit');
      for (let i = 0; i < 5; i++)
        await customer('post', '/support/tickets', me).send(ticketBody()).expect(201);
      const res = await customer('post', '/support/tickets', me).send(ticketBody()).expect(429);
      expect(res.body.error.code).toBe('RATE_LIMITED');
      expect(await db.supportTicket.count({ where: { userId: me.id } })).toBe(5);
      // Replies are not limited by this class.
      const [first] = await db.supportTicket.findMany({ where: { userId: me.id }, take: 1 });
      await customer('post', `/support/tickets/${first!.id}/messages`, me)
        .send({ message: 'Still here', requestKey: randomUUID() })
        .expect(201);
    });

    it('exports the user’s tickets with their threads', async () => {
      const me = await signedUp('export');
      const created = await customer('post', '/support/tickets', me).send(ticketBody()).expect(201);
      const res = await customer('post', '/account/export', me).send().expect(200);
      expect(res.body.sections.support.tickets).toEqual([
        expect.objectContaining({
          id: created.body.id,
          status: 'open',
          messages: expect.any(Array),
        }),
      ]);
    });
  });

  describe('admin side', () => {
    it('refuses a customer session (401) and roles without the permission (403)', async () => {
      const me = await signedUp('not-admin');
      await http()
        .get('/api/v1/admin/support/tickets')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', me.cookie)
        .expect(401);
      for (const role of ['billing_admin', 'content_admin', 'read_only_analyst'] as const) {
        const res = await admin('get', '/admin/support/tickets', as(role)).expect(403);
        expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      }
      for (const role of ['owner', 'super_admin', 'support_admin'] as const)
        await admin('get', '/admin/support/tickets', as(role)).expect(200);
    });

    it('queue, thread, reply, status, assignment — audited, masked, idempotent', async () => {
      const me = await signedUp('flow');
      const created = await customer('post', '/support/tickets', me)
        .send(ticketBody({ category: 'billing', subject: 'Charged twice' }))
        .expect(201);
      const id = created.body.id as string;
      const support = as('support_admin');

      // Queue with status filter; the support role sees a masked e-mail, the owner the full one.
      const queue = await admin(
        'get',
        '/admin/support/tickets?status=open&limit=100',
        support,
      ).expect(200);
      const row = queue.body.items.find((t: { id: string }) => t.id === id);
      expect(row).toMatchObject({ status: 'open', userId: me.id, emailMasked: true });
      expect(row.email).not.toBe(me.email);
      const pending = await admin('get', '/admin/support/tickets?status=pending', support).expect(
        200,
      );
      expect(pending.body.items.some((t: { id: string }) => t.id === id)).toBe(false);
      const owner = await admin('get', `/admin/support/tickets/${id}`, as('owner')).expect(200);
      expect(owner.body).toMatchObject({ email: me.email, emailMasked: false });
      await admin('get', '/admin/support/tickets?status=weird', support).expect(400);

      // Reads are audited (no text).
      const viewed = await admin('get', `/admin/support/tickets/${id}`, support).expect(200);
      expect(viewed.body.messages[0].body).toContain(SECRET_TEXT);
      const viewAudits = await auditRows('admin.support.ticket_viewed', id);
      expect(viewAudits.map((a) => a.actor_admin_id)).toEqual([as('owner').id, support.id]);
      expect(viewAudits[1]!.details).toMatchObject({ userId: me.id, actorRole: 'support_admin' });
      const listed = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM admin_audit_events
         WHERE action = 'admin.support.tickets_listed' AND actor_admin_id = ${support.id}::uuid`;
      expect(Number(listed[0]!.n)).toBeGreaterThanOrEqual(3);

      // Assign to me, replay, release.
      const assignKey = randomUUID();
      const assigned = await admin('post', `/admin/support/tickets/${id}/assign`, support)
        .send({ to: 'me', requestKey: assignKey })
        .expect(200);
      expect(assigned.body).toMatchObject({ changed: true, ticket: { assignedToMe: true } });
      const replayAssign = await admin('post', `/admin/support/tickets/${id}/assign`, support)
        .send({ to: 'me', requestKey: assignKey })
        .expect(200);
      expect(replayAssign.body.changed).toBe(false);
      const mineOnly = await admin('get', '/admin/support/tickets?assigned=me', support).expect(
        200,
      );
      expect(mineOnly.body.items.map((t: { id: string }) => t.id)).toContain(id);

      // Reply: open → pending; the customer sees `support`, never a staff id.
      const replyKey = randomUUID();
      const replied = await admin('post', `/admin/support/tickets/${id}/reply`, support)
        .send({ message: 'We refunded the second charge.', requestKey: replyKey })
        .expect(200);
      expect(replied.body).toMatchObject({ changed: true, ticket: { status: 'pending' } });
      expect(replied.body.ticket.messages[1]).toMatchObject({
        author: 'admin',
        authorAdminId: support.id,
        mine: true,
      });
      const replayReply = await admin('post', `/admin/support/tickets/${id}/reply`, support)
        .send({ message: 'We refunded the second charge.', requestKey: replyKey })
        .expect(200);
      expect(replayReply.body.changed).toBe(false);
      expect(await db.supportMessage.count({ where: { ticketId: id } })).toBe(2);
      const seen = await customer('get', `/support/tickets/${id}`, me).expect(200);
      expect(seen.body.status).toBe('pending');
      expect(seen.body.messages[1]).toEqual({
        id: expect.any(String),
        author: 'support',
        body: 'We refunded the second charge.',
        createdAt: expect.any(String),
      });
      expect(JSON.stringify(seen.body)).not.toContain(support.id);

      const replyAudits = await auditRows('admin.support.replied', id);
      expect(replyAudits).toHaveLength(1);
      expect(replyAudits[0]).toMatchObject({
        outcome: 'success',
        target_type: 'support_ticket',
        before: { status: 'open', assignedAdminId: support.id },
        after: { status: 'pending', assignedAdminId: support.id },
      });

      // Status: closed; the customer and support can no longer reply.
      const closed = await admin('post', `/admin/support/tickets/${id}/status`, support)
        .send({ status: 'closed', requestKey: randomUUID() })
        .expect(200);
      expect(closed.body).toMatchObject({ changed: true, ticket: { status: 'closed' } });
      const same = await admin('post', `/admin/support/tickets/${id}/status`, support)
        .send({ status: 'closed', requestKey: randomUUID() })
        .expect(200);
      expect(same.body.changed).toBe(false);
      const customerRefused = await customer('post', `/support/tickets/${id}/messages`, me)
        .send({ message: 'Hello?', requestKey: randomUUID() })
        .expect(409);
      expect(customerRefused.body.error.details).toEqual({ reason: 'ticket_closed' });
      const adminRefused = await admin('post', `/admin/support/tickets/${id}/reply`, support)
        .send({ message: 'One more thing', requestKey: randomUUID() })
        .expect(409);
      expect(adminRefused.body.error.code).toBe('CONFLICT');
      const refusedAudits = (await auditRows('admin.support.replied', id)).filter(
        (a) => a.outcome === 'refused',
      );
      expect(refusedAudits[0]!.details).toMatchObject({ refusal: 'ticket_closed' });

      // Reopen to resolved; a customer reply reopens it to open.
      await admin('post', `/admin/support/tickets/${id}/status`, support)
        .send({ status: 'resolved', requestKey: randomUUID() })
        .expect(200);
      const reopened = await customer('post', `/support/tickets/${id}/messages`, me)
        .send({ message: 'It happened again', requestKey: randomUUID() })
        .expect(201);
      expect(reopened.body.status).toBe('open');

      // Release the assignment.
      const released = await admin('post', `/admin/support/tickets/${id}/assign`, support)
        .send({ to: 'nobody', requestKey: randomUUID() })
        .expect(200);
      expect(released.body.ticket.assignedAdminId).toBeNull();

      // Nothing in the audit log carries the subject or message text.
      const all = await db.$queryRaw<{ blob: string }[]>`
        SELECT coalesce(details::text, '') || coalesce(before::text, '') || coalesce(after::text, '') AS blob
          FROM admin_audit_events WHERE target_id = ${id}`;
      for (const { blob } of all) {
        expect(blob).not.toContain(SECRET_TEXT);
        expect(blob).not.toContain('Charged twice');
        expect(blob).not.toContain('refunded');
      }
    });

    it('a support admin without the write permission is refused; unknown tickets are 404', async () => {
      await admin('get', `/admin/support/tickets/${randomUUID()}`, as('support_admin')).expect(404);
      await admin('post', `/admin/support/tickets/${randomUUID()}/reply`, as('support_admin'))
        .send({ message: 'x', requestKey: randomUUID() })
        .expect(404);
      const res = await admin(
        'post',
        `/admin/support/tickets/${randomUUID()}/status`,
        as('content_admin'),
      )
        .send({ status: 'closed', requestKey: randomUUID() })
        .expect(403);
      expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
    });
  });
});
