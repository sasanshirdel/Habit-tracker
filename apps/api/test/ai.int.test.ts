import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { AiProvider } from '@habit/ai';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AI_PROVIDER, AiPromptService, aiStatusSchema } from '../src/modules/ai/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P7-01, ADR-0061): the AI module inside the whole API on PostgreSQL + Redis —
// the configured provider (fake, with a sentinel key set), `GET /ai/status`, and prompt versioning
// on `ai_prompt_versions` (immutability trigger, one active version per key, render). No network:
// the fake provider runs in-process.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const SENTINEL = 'sk-int-SENTINEL-must-never-leave-the-server-42';
const PRIVATE = 'my private journal line about the dentist';

describe('AI provider and prompt versions (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let prompts: AiPromptService;
  const logLines: string[] = [];
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const key = (label: string) => `test.${label}${Date.now()}${++seq}`;

  async function signedIn(): Promise<string> {
    const email = `ai.${Date.now()}.${++seq}@example.test`;
    const post = (path: string) =>
      http().post(`/api/v1${path}`).set('X-Forwarded-For', freshIp()).set('Origin', ORIGIN);
    await post('/auth/register')
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    return (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}ai`;
    process.env.TRUST_PROXY = '1';
    process.env.AI_PROVIDER = 'fake';
    process.env.AI_API_KEY = SENTINEL;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const logger = new JsonLogger({
      service: 'api',
      level: 'debug',
      format: 'json',
      includeErrorMessages: true,
      write: (line: string) => logLines.push(line),
    });
    app = await createApp(AppModule, { logger });
    await app.init();
    await awaitAppReady(app);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    prompts = app.get(AiPromptService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_API_KEY;
  });

  describe('GET /ai/status', () => {
    it('requires a session', async () => {
      await http().get('/api/v1/ai/status').expect(401);
    });

    it('says whether AI is on and which provider — never the key', async () => {
      const cookie = await signedIn();
      const res = await http().get('/api/v1/ai/status').set('Cookie', cookie).expect(200);
      expect(res.body).toEqual({ enabled: true, provider: 'fake' });
      expect(aiStatusSchema.parse(res.body)).toEqual(res.body);
      expect(res.text).not.toContain(SENTINEL);
      expect(JSON.stringify(res.headers)).not.toContain(SENTINEL);
    });
  });

  describe('the configured provider', () => {
    it('is the fake provider from config; calls log metadata only', async () => {
      const ai = app.get<AiProvider>(AI_PROVIDER);
      expect([ai.name, ai.enabled, ai.model]).toEqual(['fake', true, 'fake-1']);
      const chat = await ai.chat([{ role: 'user', content: PRIVATE }], { purpose: 'test.chat' });
      expect(chat.text).not.toContain('dentist');
      const plan = await ai.structured(
        [{ role: 'user', content: PRIVATE }],
        z.strictObject({ title: z.string().min(1), minutes: z.number().int().min(5) }),
        { schemaName: 'plan', purpose: 'test.structured' },
      );
      expect(plan.data.minutes).toBe(5);
      const lines = logLines.filter((l) => l.includes('"ai call"'));
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.join('\n')).toContain('"purpose":"test.structured"');
      const everything = logLines.join('\n');
      expect(everything).not.toContain('dentist');
      expect(everything).not.toContain(SENTINEL);
    });
  });

  describe('prompt versions', () => {
    it('creates numbered versions, resolves and renders the active one, rolls back by activation', async () => {
      const k = key('coach');
      const v1 = await prompts.createVersion({
        key: k,
        template: 'Summarise {{days}} days for {{locale}}.',
        outputSchema: 'summary',
        activate: true,
      });
      const v2 = await prompts.createVersion({
        key: k,
        template: 'v2: {{days}} days ({{locale}}).',
      });
      expect([v1.version, v1.active, v2.version, v2.active]).toEqual([1, true, 2, false]);
      expect((await prompts.resolveActive(k)).version).toBe(1);

      await prompts.activate(k, 2);
      expect(await prompts.render(k, { days: 30, locale: 'fa' })).toEqual({
        key: k,
        version: 2,
        text: 'v2: 30 days (fa).',
        outputSchema: null,
        modelHint: null,
      });
      await prompts.activate(k, 1); // rollback
      expect((await prompts.render(k, { days: 7, locale: 'en' })).text).toBe(
        'Summarise 7 days for en.',
      );
      expect((await prompts.listVersions(k)).map((v) => [v.version, v.active])).toEqual([
        [1, true],
        [2, false],
      ]);
      const v3 = await prompts.createVersion({ key: k, template: 'v3 {{days}}', activate: true });
      expect(v3.version).toBe(3);
      expect((await prompts.listVersions(k)).filter((v) => v.active).map((v) => v.version)).toEqual(
        [3],
      );
    });

    it('concurrent creates get distinct version numbers', async () => {
      const k = key('race');
      const made = await Promise.all(
        Array.from({ length: 5 }, (_, i) => prompts.createVersion({ key: k, template: `t${i}` })),
      );
      expect(made.map((m) => m.version).sort()).toEqual([1, 2, 3, 4, 5]);
    });

    it('typed failures: unknown key, missing variable, bad key, bad template', async () => {
      const k = key('fail');
      await expect(prompts.render(k)).rejects.toMatchObject({ code: 'PROMPT_NOT_FOUND' });
      await prompts.createVersion({ key: k, template: 'Hi {{name}}', activate: true });
      await expect(prompts.render(k, {})).rejects.toMatchObject({
        code: 'PROMPT_VARIABLE_MISSING',
      });
      await expect(prompts.activate(k, 9)).rejects.toMatchObject({ code: 'PROMPT_NOT_FOUND' });
      await expect(prompts.createVersion({ key: 'Bad Key', template: 'x' })).rejects.toMatchObject({
        code: 'PROMPT_KEY_INVALID',
      });
      await expect(prompts.createVersion({ key: k, template: '{{ oops' })).rejects.toMatchObject({
        code: 'PROMPT_TEMPLATE_INVALID',
      });
    });

    it('the database keeps versions immutable and one active version per key', async () => {
      const k = key('db');
      const v1 = await prompts.createVersion({ key: k, template: 'one', activate: true });
      await prompts.createVersion({ key: k, template: 'two' });
      await expect(
        db.$executeRaw`UPDATE ai_prompt_versions SET template = 'edited' WHERE id = ${v1.id}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        db.$executeRaw`UPDATE ai_prompt_versions SET active = true WHERE key = ${k} AND version = 2`,
      ).rejects.toThrow(/ai_prompt_versions_one_active_per_key/);
      await expect(
        db.$executeRaw`INSERT INTO ai_prompt_versions (id, key, version, template) VALUES (gen_random_uuid(), ${k}, 1, 'dup')`,
      ).rejects.toThrow(/ai_prompt_versions_key_version_key/);
      await expect(
        db.$executeRaw`INSERT INTO ai_prompt_versions (id, key, version, template) VALUES (gen_random_uuid(), 'Not A Key', 1, 'x')`,
      ).rejects.toThrow(/ai_prompt_versions_key_check/);
      // Switching the flag is allowed (that is how activation works).
      await db.$executeRaw`UPDATE ai_prompt_versions SET active = false WHERE id = ${v1.id}::uuid`;
    });

    it('is system data: no user_id column and no reference to users', async () => {
      const columns = await db.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'ai_prompt_versions'`;
      expect(columns.map((c) => c.column_name)).not.toContain('user_id');
      const refs = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_constraint
        WHERE contype = 'f' AND conrelid = 'ai_prompt_versions'::regclass`;
      expect(Number(refs[0]!.n)).toBe(0);
    });
  });
});
