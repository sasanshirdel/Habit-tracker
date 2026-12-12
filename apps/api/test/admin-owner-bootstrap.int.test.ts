import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { main as bootstrapCli } from '../src/modules/admin/bootstrap-owner.cli.js';
import {
  generateEnrolmentToken,
  hashEnrolmentToken,
} from '../src/modules/admin/enrolment-token.js';
import {
  bootstrapOwner,
  reissueOwnerEnrolment,
  type OperatorContext,
} from '../src/modules/admin/owner-bootstrap.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-02, SECURITY.md §2, ADR-0085): owner bootstrap on a real PostgreSQL and
// Redis — the bootstrap creates a pending, password-less Owner and a hashed single-use token; a
// second attempt (and N concurrent ones) is refused and audited; the CLI entry point never takes a
// password; enrolment through the token sets the password, enrols TOTP, issues recovery codes and
// only then activates the identity; expired, spent and malformed tokens get one answer; the
// re-issue path; the audit trail is append-only.
//
// Files share one database and run one after another; earlier files create Owners directly, so
// this file starts by removing them (the bootstrap refuses while any Owner exists).
/** JSON of database rows (audit `seq` is a BigInt since P10-05). */
const dump = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'owner chose this long passphrase';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x3c).toString('base64');
const CONTEXT: OperatorContext = { operator: 'ops-alice', host: 'api-1.internal', pid: 4242 };

let seq = 0;
const uniqueEmail = (label: string) => `adm.boot.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;

describe('owner bootstrap and enrolment (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const http = () => request(app.getHttpServer());

  const start = (token: string, password = PASSWORD) =>
    http()
      .post('/api/v1/admin/enrolment/start')
      .set('X-Forwarded-For', freshIp())
      .send({ token, password });
  const complete = (token: string, code: string) =>
    http()
      .post('/api/v1/admin/enrolment/complete')
      .set('X-Forwarded-For', freshIp())
      .send({ token, code });
  const login = (email: string, password = PASSWORD) =>
    http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password });

  /** A pending (non-owner) identity with a token, as a future invite would create it. */
  async function pendingAdmin(
    label: string,
    expiresInMs = 10 * 60_000,
  ): Promise<{ id: string; email: string; token: string }> {
    const email = uniqueEmail(label);
    const admin = await db.adminIdentity.create({
      data: { email, role: 'support_admin', status: 'pending' },
      select: { id: true },
    });
    const token = generateEnrolmentToken();
    const now = Date.now();
    await db.adminEnrolmentToken.create({
      data: {
        adminId: admin.id,
        tokenHash: hashEnrolmentToken(token)!,
        createdAt: new Date(now - 60_000),
        expiresAt: new Date(now - 60_000 + expiresInMs),
      },
    });
    return { id: admin.id, email, token };
  }

  async function removeOwners(): Promise<void> {
    await db.adminIdentity.deleteMany({ where: { role: 'owner' } });
  }

  const audits = (action: string, since: Date) =>
    db.adminAuditEvent.findMany({
      where: { action, occurredAt: { gte: since } },
      orderBy: { occurredAt: 'asc' },
    });

  /** Runs start → complete for a token; returns the TOTP secret and recovery codes. */
  async function enrol(token: string): Promise<{ secret: Buffer; recoveryCodes: string[] }> {
    const started = await start(token).expect(200);
    const secret = base32Decode(started.body.secret as string)!;
    const done = await complete(token, hotp(secret, totpStep(Date.now()))).expect(200);
    return { secret, recoveryCodes: done.body.recoveryCodes as string[] };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminboot`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.ADMIN_CORS_ORIGINS = 'http://admin.localhost:3100';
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
    const { RedisConnection } = await import('../src/queue/index.js');
    const connection = app.get(RedisConnection);
    await waitForRedisReady(connection);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    await removeOwners();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
  });

  describe('bootstrap and refusal', () => {
    it('creates a pending, password-less Owner with a hashed, expiring single-use token (audited)', async () => {
      const since = new Date();
      const email = uniqueEmail('owner');
      const result = await bootstrapOwner(db, { email, ttlMinutes: 30, context: CONTEXT });
      if (result.kind !== 'issued') throw new Error(`refused: ${result.reason}`);
      expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const owner = await db.adminIdentity.findUniqueOrThrow({ where: { id: result.adminId } });
      expect(owner).toMatchObject({ email, role: 'owner', status: 'pending', passwordHash: null });
      const tokens = await db.adminEnrolmentToken.findMany({ where: { adminId: owner.id } });
      expect(tokens).toHaveLength(1);
      expect(Buffer.from(tokens[0]!.tokenHash)).toEqual(
        Buffer.from(hashEnrolmentToken(result.token)!),
      );
      expect(Buffer.from(tokens[0]!.tokenHash).toString('latin1')).not.toContain(result.token);
      const ttl = tokens[0]!.expiresAt.getTime() - tokens[0]!.createdAt.getTime();
      expect(ttl).toBe(30 * 60_000);
      expect(tokens[0]!.usedAt).toBeNull();

      const [audit] = await audits('admin.owner.bootstrap', since);
      expect(audit).toMatchObject({
        outcome: 'success',
        actorType: 'operator',
        actorLabel: 'ops-alice',
        actorAdminId: null,
        host: 'api-1.internal',
        targetAdminId: owner.id,
        details: { ttlMinutes: 30, pid: 4242 },
      });
      expect(dump(audit)).not.toContain(result.token);

      // A pending Owner cannot sign in with anything.
      await login(email).expect(401);
    });

    it('refuses a second bootstrap (any address) and audits the refusal', async () => {
      const since = new Date();
      const owners = await db.adminIdentity.findMany({ where: { role: 'owner' } });
      expect(owners).toHaveLength(1);
      for (const email of [uniqueEmail('second'), owners[0]!.email]) {
        const again = await bootstrapOwner(db, { email, ttlMinutes: 10, context: CONTEXT });
        expect(again).toEqual({ kind: 'refused', reason: 'owner_exists' });
      }
      expect(await db.adminIdentity.count({ where: { role: 'owner' } })).toBe(1);
      const refused = await audits('admin.owner.bootstrap', since);
      expect(refused).toHaveLength(2);
      for (const row of refused) {
        expect(row).toMatchObject({
          outcome: 'refused',
          actorType: 'operator',
          actorLabel: 'ops-alice',
          targetAdminId: owners[0]!.id,
          details: { reason: 'owner_exists', pid: 4242 },
        });
      }
    });

    it('refuses through the CLI entry point too (exit 1, audited) and never takes a password', async () => {
      const since = new Date();
      const out: string[] = [];
      const err: string[] = [];
      const stdout = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => (out.push(String(chunk)), true));
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: string | Uint8Array) => (err.push(String(chunk)), true));
      try {
        expect(await bootstrapCli(['--email', uniqueEmail('cli')])).toBe(1);
        expect(err.join('')).toContain('An Owner already exists');
        expect(
          await bootstrapCli(['--email', uniqueEmail('cli'), '--password', 'hunter2hunter2']),
        ).toBe(2);
        expect(err.join('')).toContain('never takes a password');
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      expect(out.join('')).toBe('');
      const rows = await audits('admin.owner.bootstrap', since);
      // Only the refused bootstrap is recorded; the usage error never reached the database.
      expect(rows.map((r) => r.outcome)).toEqual(['refused']);
      expect(rows[0]!.details).toMatchObject({ reason: 'owner_exists', pid: process.pid });
    });

    it('lets exactly one of several concurrent bootstraps create the Owner', async () => {
      await removeOwners();
      const since = new Date();
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          bootstrapOwner(db, {
            email: uniqueEmail(`race${i}`),
            ttlMinutes: 15,
            context: CONTEXT,
          }),
        ),
      );
      expect(results.filter((r) => r.kind === 'issued')).toHaveLength(1);
      expect(results.filter((r) => r.kind === 'refused')).toHaveLength(5);
      expect(await db.adminIdentity.count({ where: { role: 'owner' } })).toBe(1);
      const rows = await audits('admin.owner.bootstrap', since);
      expect(rows.map((r) => r.outcome).sort()).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'success',
      ]);
    });

    it('re-issues a token only for a pending Owner that never enrolled and has no live token', async () => {
      const owner = await db.adminIdentity.findFirstOrThrow({ where: { role: 'owner' } });
      const since = new Date();
      const reissue = (email: string) =>
        reissueOwnerEnrolment(db, { email, ttlMinutes: 10, context: CONTEXT });

      expect(await reissue(owner.email)).toEqual({ kind: 'refused', reason: 'token_still_valid' });
      expect(await reissue(uniqueEmail('other'))).toEqual({
        kind: 'refused',
        reason: 'email_mismatch',
      });
      // Let the live token expire (keeping the 30-minute CHECK).
      await db.adminEnrolmentToken.updateMany({
        where: { adminId: owner.id },
        data: {
          createdAt: new Date(Date.now() - 40 * 60_000),
          expiresAt: new Date(Date.now() - 20 * 60_000),
        },
      });
      const again = await reissue(owner.email.toUpperCase());
      if (again.kind !== 'issued') throw new Error(`refused: ${again.reason}`);
      expect(again.adminId).toBe(owner.id);
      expect(await db.adminEnrolmentToken.count({ where: { adminId: owner.id } })).toBe(2);

      const rows = await audits('admin.owner.enrolment_reissued', since);
      expect(rows.map((r) => [r.outcome, (r.details as { reason?: string }).reason])).toEqual([
        ['refused', 'token_still_valid'],
        ['refused', 'email_mismatch'],
        ['success', undefined],
      ]);
    });
  });

  describe('enrolment', () => {
    it('sets the password, enrols TOTP, issues recovery codes and only then activates the Owner', async () => {
      const owner = await db.adminIdentity.findFirstOrThrow({ where: { role: 'owner' } });
      const since = new Date();
      // Fresh token for the Owner (the earlier ones expired in the re-issue test or were used).
      await db.adminEnrolmentToken.updateMany({
        where: { adminId: owner.id },
        data: {
          createdAt: new Date(Date.now() - 40 * 60_000),
          expiresAt: new Date(Date.now() - 20 * 60_000),
        },
      });
      const issued = await reissueOwnerEnrolment(db, {
        email: owner.email,
        ttlMinutes: 30,
        context: CONTEXT,
      });
      if (issued.kind !== 'issued') throw new Error(`refused: ${issued.reason}`);
      const token = issued.token;

      // Completing before starting: nothing to confirm yet.
      const early = await complete(token, '123456').expect(409);
      expect(early.body.error.code).toBe('ADMIN_MFA_ENROLMENT_REQUIRED');

      // Weak password refused by the shared policy; nothing stored.
      await start(token, 'short').expect(400);
      expect(
        (await db.adminIdentity.findUniqueOrThrow({ where: { id: owner.id } })).passwordHash,
      ).toBeNull();

      const started = await start(token).expect(200);
      expect(started.body).toEqual({
        secret: expect.stringMatching(/^[A-Z2-7]{32}$/),
        otpauthUri: expect.stringMatching(/^otpauth:\/\/totp\//),
        expiresAt: issued.expiresAt.toISOString(),
      });
      const secret = base32Decode(started.body.secret as string)!;
      const mid = await db.adminIdentity.findUniqueOrThrow({ where: { id: owner.id } });
      expect(mid.status).toBe('pending');
      expect(mid.passwordHash).toMatch(/^\$argon2id\$/);
      // Password set but MFA not enrolled: still no sign-in.
      await login(owner.email).expect(401);

      const wrong = await complete(token, hotp(secret, totpStep(Date.now()) + 7)).expect(401);
      expect(wrong.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      expect((await db.adminIdentity.findUniqueOrThrow({ where: { id: owner.id } })).status).toBe(
        'pending',
      );

      const done = await complete(token, hotp(secret, totpStep(Date.now()))).expect(200);
      expect(done.body).toEqual({ status: 'active', recoveryCodes: expect.any(Array) });
      expect(done.body.recoveryCodes).toHaveLength(10);
      expect(done.headers['set-cookie']).toBeUndefined();

      const after = await db.adminIdentity.findUniqueOrThrow({ where: { id: owner.id } });
      expect(after.status).toBe('active');
      const used = await db.adminEnrolmentToken.findUniqueOrThrow({
        where: { tokenHash: hashEnrolmentToken(token)! },
      });
      expect(used.usedAt).not.toBeNull();

      // Single use: the spent token opens nothing any more.
      for (const res of [
        await start(token).expect(401),
        await complete(token, '000000').expect(401),
      ])
        expect(res.body.error.code).toBe('ADMIN_ENROLMENT_INVALID_TOKEN');

      // The Owner now signs in normally: password, then TOTP (a later step than enrolment's).
      const signedIn = await login(owner.email).expect(200);
      const cookie = (signedIn.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const verified = await http()
        .post('/api/v1/admin/mfa/verify')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', cookie)
        .set('X-CSRF-Token', signedIn.body.csrfToken as string)
        .send({ method: 'recovery_code', code: done.body.recoveryCodes[0] })
        .expect(200);
      expect(verified.body.mfaVerified).toBe(true);

      const [audit] = await audits('admin.enrolment.completed', since);
      expect(audit).toMatchObject({
        outcome: 'success',
        actorType: 'admin',
        actorAdminId: owner.id,
        targetAdminId: owner.id,
        details: { factor: 'totp' },
      });

      // Now that the Owner is active, no re-issue and no new bootstrap.
      expect(
        await reissueOwnerEnrolment(db, { email: owner.email, ttlMinutes: 10, context: CONTEXT }),
      ).toEqual({ kind: 'refused', reason: 'owner_not_pending' });
      expect(
        await bootstrapOwner(db, { email: uniqueEmail('late'), ttlMinutes: 10, context: CONTEXT }),
      ).toEqual({ kind: 'refused', reason: 'owner_exists' });
    });

    it('gives one answer for malformed, unknown and expired tokens', async () => {
      const expired = await pendingAdmin('expired', 30_000);
      for (const token of ['nope', generateEnrolmentToken(), expired.token]) {
        const res = await start(token).expect(401);
        expect(res.body.error.code).toBe('ADMIN_ENROLMENT_INVALID_TOKEN');
        expect(dump(res.body)).not.toContain(expired.email);
      }
      expect(
        (await db.adminIdentity.findUniqueOrThrow({ where: { id: expired.id } })).passwordHash,
      ).toBeNull();
    });

    it('can be restarted with the same token until it completes (new password, new secret)', async () => {
      const pending = await pendingAdmin('restart');
      const first = await start(pending.token).expect(200);
      const second = await start(pending.token, `${PASSWORD} v2`).expect(200);
      expect(second.body.secret).not.toBe(first.body.secret);
      const stale = base32Decode(first.body.secret as string)!;
      await complete(pending.token, hotp(stale, totpStep(Date.now()))).expect(401);
      const { recoveryCodes } = await enrol(pending.token).catch(async () => {
        throw new Error('token should still be usable');
      });
      expect(recoveryCodes).toHaveLength(10);
      await login(pending.email, PASSWORD).expect(200);
    });
  });

  describe('database guards', () => {
    it('keeps the audit trail append-only', async () => {
      const row = await db.adminAuditEvent.findFirstOrThrow();
      await expect(
        db.adminAuditEvent.update({ where: { id: row.id }, data: { outcome: 'refused' } }),
      ).rejects.toThrow();
      await expect(db.adminAuditEvent.delete({ where: { id: row.id } })).rejects.toThrow();
      await expect(db.$executeRawUnsafe('TRUNCATE "admin_audit_events"')).rejects.toThrow();
      expect(await db.adminAuditEvent.count({ where: { id: row.id } })).toBe(1);
    });

    it('refuses tokens that live longer than 30 minutes or are not 32-byte hashes', async () => {
      const { id } = await pendingAdmin('checks');
      const now = Date.now();
      await expect(
        db.adminEnrolmentToken.create({
          data: {
            adminId: id,
            tokenHash: hashEnrolmentToken(generateEnrolmentToken())!,
            createdAt: new Date(now),
            expiresAt: new Date(now + 31 * 60_000),
          },
        }),
      ).rejects.toThrow();
      await expect(
        db.adminEnrolmentToken.create({
          data: {
            adminId: id,
            tokenHash: new Uint8Array(16),
            createdAt: new Date(now),
            expiresAt: new Date(now + 60_000),
          },
        }),
      ).rejects.toThrow();
    });
  });
});
