import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  FAKE_SIGNATURE_HEADER,
  money,
  signWebhookPayload,
  type PaymentGateway,
  type PaymentRegistry,
} from '@habit/payments';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type * as BillingModule from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-09, ADR-0081): coupons on a real PostgreSQL + Redis — the validate
// route (auth, CSRF, strict rate limit, uniform errors), pricing, reservations keyed by the
// payment's idempotency key, **concurrency** (N parallel reservations against a limit of M, per
// user and in total), the database guards that make over-redemption impossible even without the
// service, redemption / release on payment settlement (webhook, reconciliation), expiry, export,
// account deletion and the audited admin functions. `PAYMENTS_PROVIDER=fake`: no network, no money.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const SECRET = `fake-webhook-coupons-secret-${randomUUID()}`;
const DAY = 86_400_000;
const MINUTE = 60_000;

describe('coupons (whole API, fake provider)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let billing: typeof BillingModule;
  let coupons: BillingModule.CouponService;
  let gateway: PaymentGateway;
  let reconciler: BillingModule.PaymentsReconcileService;
  let exporter: BillingModule.BillingDataExportContributor;
  let seq = 0;
  let ipSeq = 0;
  let evtSeq = 0;
  const priceBackup: { id: string; active: boolean; placeholder: boolean }[] = [];
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const newCode = (prefix = 'T') =>
    `${prefix}${Date.now().toString(36)}${(++seq).toString(36)}`.toUpperCase().slice(0, 32);

  async function signedUp(label: string) {
    const email = `coupons.${label}.${Date.now()}.${++seq}@example.test`;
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

  /** A user row without the HTTP sign-up (for the parallel-reservation tests). */
  async function bareUser(label: string): Promise<string> {
    const row = await db.user.create({
      data: { email: `coupons.bare.${label}.${Date.now()}.${++seq}@example.test` },
      select: { id: true },
    });
    return row.id;
  }

  const validate = (who: Signed, body: Record<string, unknown>) =>
    http()
      .post('/api/v1/billing/coupons/validate')
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf)
      .send(body);

  const make = (input: Partial<BillingModule.CouponCreateInput> = {}) =>
    billing.createCoupon(
      db,
      { code: newCode(), percentOff: 20, ...input } as BillingModule.CouponCreateInput,
      'ops@example.test',
    );

  const reserve = (
    userId: string,
    code: string,
    over: Partial<BillingModule.CouponReserveInput> = {},
  ) =>
    coupons.reserve({
      userId,
      code,
      planKey: 'pro',
      interval: 'month',
      currency: 'USD',
      idempotencyKey: `checkout-${randomUUID()}`,
      ...over,
    });

  /** Our `payments` row for a reservation, at the fake (what P9-08's checkout will do). */
  async function paymentFor(userId: string, key: string, amountMinor: number, createdAt?: Date) {
    const amount = money(amountMinor, 'USD');
    // The fake numbers its references per process (`fake_pay_000001`, …); rows left by an
    // earlier file in this run's database may already hold the next one, so skip past them.
    let session: Awaited<ReturnType<PaymentGateway['createCheckout']>>;
    do {
      session = await gateway.createCheckout({
        idempotencyKey: `${key}-fake-${randomUUID()}`,
        amount,
        purpose: 'initial',
        reference: `ref-${randomUUID()}`,
        returnUrl: 'https://app.example.invalid/billing/return',
      });
    } while (
      await db.payment.findFirst({
        where: { provider: 'fake', providerRef: session.providerRef },
        select: { id: true },
      })
    );
    const row = await db.payment.create({
      data: {
        userId,
        provider: 'fake',
        providerRef: session.providerRef,
        purpose: 'initial',
        planKey: 'pro',
        amountMinor: BigInt(amountMinor),
        currency: 'USD',
        idempotencyKey: key,
        periodEndsAt: new Date(Date.now() + 30 * DAY),
        ...(createdAt ? { createdAt } : {}),
      },
    });
    return { session, row, amount };
  }

  const webhook = async (ref: string, kind: string, amountMinor: number) => {
    const body = JSON.stringify({
      id: `evt_cpn_${Date.now()}_${++evtSeq}`,
      type: kind,
      ref,
      purpose: 'initial',
      amount: { amountMinor, currency: 'USD' },
      at: new Date().toISOString(),
    });
    const signature = signWebhookPayload({
      secret: SECRET,
      payload: body,
      timestamp: Math.floor(Date.now() / 1000),
    });
    await http()
      .post('/api/v1/billing/webhooks/fake')
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json')
      .set(FAKE_SIGNATURE_HEADER, signature)
      .send(body)
      .expect(200);
  };

  const couponRow = (code: string) => db.coupon.findUniqueOrThrow({ where: { code } });
  const held = (couponId: string) =>
    db.couponRedemption.count({ where: { couponId, status: { not: 'released' } } });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}coupons`;
    process.env.TRUST_PROXY = '1';
    process.env.PAYMENTS_PROVIDER = 'fake';
    process.env.PAYMENTS_FAKE_WEBHOOK_SECRET = SECRET;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    billing = await import('../src/modules/billing/index.js');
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
    const registry = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY);
    gateway = registry.byProvider('fake')!;
    coupons = app.get(billing.CouponService);
    exporter = app.get(billing.BillingDataExportContributor);
    reconciler = new billing.PaymentsReconcileService(
      app.get(PrismaService),
      app.get(billing.PaymentWebhookService),
      app.get(billing.SubscriptionLifecycleService),
      registry,
    );
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    // Offer the seeded pro prices for this file only (they are hidden placeholders by default);
    // restored in afterAll. Monthly USD 4.99 / IRR 3,000,000; yearly USD 39.99.
    const prices = await db.planPrice.findMany({
      where: {
        planVersion: { status: 'published', plan: { key: 'pro' } },
        interval: { in: ['month', 'year'] },
      },
      select: { id: true, active: true, placeholder: true },
    });
    priceBackup.push(...prices);
    await db.planPrice.updateMany({
      where: { id: { in: prices.map((p) => p.id) } },
      data: { active: true, placeholder: false },
    });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      for (const p of priceBackup) {
        await db.planPrice.update({
          where: { id: p.id },
          data: { active: p.active, placeholder: p.placeholder },
        });
      }
      // Leave no reservation behind for later files' reconciliation runs, and remove this file's
      // users: their `fake` payments use the fake's per-process reference sequence
      // (`fake_pay_000001`, …), which the next file's fake restarts — leftovers would collide.
      await db.couponRedemption.updateMany({
        where: { status: 'reserved' },
        data: { status: 'released', releasedAt: new Date(), releaseReason: 'canceled' },
      });
      await db.user.deleteMany({ where: { email: { startsWith: 'coupons.' } } });
    }
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.PAYMENTS_PROVIDER;
    delete process.env.PAYMENTS_FAKE_WEBHOOK_SECRET;
  });

  describe('POST /billing/coupons/validate', () => {
    it('prices an offered plan with a coupon, normalising the code; nothing is reserved', async () => {
      const me = await signedUp('quote');
      const { code } = await make({ percentOff: 20 });
      const typed = `  ${code.slice(0, 3).toLowerCase()}-${code.slice(3).toLowerCase()} `;
      const res = await validate(me, {
        code: typed,
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
      }).expect(200);
      expect(res.body).toEqual({
        code,
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
        priceMinor: 499,
        discountMinor: 99,
        amountMinor: 400,
        minimumApplied: false,
      });
      const irr = await validate(me, {
        code,
        planKey: 'pro',
        interval: 'month',
        currency: 'IRR',
      }).expect(200);
      expect(irr.body).toMatchObject({
        priceMinor: 3_000_000,
        discountMinor: 600_000,
        amountMinor: 2_400_000,
      });
      const fixed = await make({ percentOff: undefined, amountOffUsd: 10_000 });
      const floor = await validate(me, {
        code: fixed.code,
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
      }).expect(200);
      expect(floor.body).toMatchObject({
        amountMinor: 50,
        discountMinor: 449,
        minimumApplied: true,
      });
      expect(await db.couponRedemption.count({ where: { userId: me.id } })).toBe(0);
      expect((await couponRow(code)).claimedCount).toBe(0);
    });

    it('needs a session and a CSRF token, and a strict body', async () => {
      const me = await signedUp('guards');
      const body = { code: 'ANYCODE1', planKey: 'pro', interval: 'month', currency: 'USD' };
      const anon = await http()
        .post('/api/v1/billing/coupons/validate')
        .set('Origin', ORIGIN)
        .send(body)
        .expect(401);
      expect(anon.body.error.code).toBe('UNAUTHENTICATED');
      const noCsrf = await http()
        .post('/api/v1/billing/coupons/validate')
        .set('Cookie', me.cookie)
        .set('Origin', ORIGIN)
        .send(body)
        .expect(403);
      expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
      await validate(me, { ...body, userId: me.id }).expect(400);
      await validate(me, { ...body, currency: 'EUR' }).expect(400);
    });

    it('answers every unusable coupon with the same 422, never revealing whether it exists', async () => {
      const today = new Date();
      const iso = (offsetDays: number) =>
        new Date(today.getTime() + offsetDays * DAY).toISOString().slice(0, 10);
      const payer = await signedUp('uniform-payer');
      const other = await signedUp('uniform-other');
      // Ten neutral refusals from one user, the two that depend on the payer from the payer: the
      // `coupon` rate-limit class allows 10 attempts per user per window.
      const neutral = await signedUp('uniform-neutral');
      const deactivated = await make();
      await billing.deactivateCoupon(db, deactivated.code, 'ops@example.test', 'test');
      const usedUp = await make({ maxRedemptions: 1 });
      await reserve(other.id, usedUp.code);
      const mine = await make({ perUserLimit: 1 });
      await reserve(payer.id, mine.code);
      const firstTime = await make({ firstTimeOnly: true });
      const paid = await paymentFor(payer.id, `paid-${randomUUID()}`, 499);
      await webhook(paid.session.providerRef, 'payment.succeeded', 499);
      const cases: [string, string, Record<string, string>?][] = [
        ['unknown', newCode('NOPE')],
        ['malformed', 'x'],
        ['deactivated', deactivated.code],
        ['expired', (await make({ validFrom: iso(-10), validUntil: iso(-1) })).code],
        ['not yet valid', (await make({ validFrom: iso(2) })).code],
        ['other plan', (await make({ planKeys: ['team'] })).code],
        ['other interval', (await make({ intervals: ['year'] })).code],
        [
          'fixed without this currency',
          (await make({ percentOff: undefined, amountOffIrr: 100_000 })).code,
        ],
        ['used up', usedUp.code],
        ['per-user limit', mine.code],
        ['first payments only', firstTime.code],
        ['price not offered', (await make()).code, { interval: 'lifetime' }],
      ];
      const seen = new Set<string>();
      for (const [label, code, over] of cases) {
        const asPayer = label === 'per-user limit' || label === 'first payments only';
        const res = await validate(asPayer ? payer : neutral, {
          code,
          planKey: 'pro',
          interval: 'month',
          currency: 'USD',
          ...over,
        });
        expect(res.status, label).toBe(422);
        const { requestId: _ignored, ...rest } = res.body.error as Record<string, unknown>;
        seen.add(JSON.stringify(rest));
        expect(rest, label).toEqual({
          code: 'COUPON_INVALID',
          message: 'This coupon cannot be used.',
        });
      }
      expect(seen.size).toBe(1);
      // The first-time coupon still works for someone who never paid.
      await validate(other, {
        code: firstTime.code,
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
      }).expect(200);
    });

    it('is rate-limited per user (class `coupon`: 10 per 15 minutes), right or wrong codes alike', async () => {
      const me = await signedUp('rate');
      const { code } = await make();
      const body = { planKey: 'pro', interval: 'month', currency: 'USD' };
      for (let i = 0; i < 10; i += 1) {
        const res = await validate(me, { ...body, code: i % 2 === 0 ? code : newCode('BAD') });
        expect([200, 422]).toContain(res.status);
      }
      const limited = await validate(me, { ...body, code }).expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Another user is not affected.
      await validate(await signedUp('rate-other'), { ...body, code }).expect(200);
    });
  });

  describe('reservations and concurrency', () => {
    it('N parallel reservations by different users against max M: exactly M succeed', async () => {
      const M = 5;
      const N = 24;
      const { code } = await make({ maxRedemptions: M });
      const users = await Promise.all(Array.from({ length: N }, (_, i) => bareUser(`par${i}`)));
      const results = await Promise.allSettled(users.map((u) => reserve(u, code)));
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter((r) => r.status === 'rejected');
      expect(ok).toHaveLength(M);
      expect(refused).toHaveLength(N - M);
      for (const r of refused) {
        expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'COUPON_INVALID' });
      }
      const coupon = await couponRow(code);
      expect(coupon.claimedCount).toBe(M);
      expect(await held(coupon.id)).toBe(M);
      for (const r of ok) {
        expect((r as PromiseFulfilledResult<BillingModule.CouponReservation>).value).toMatchObject({
          status: 'reserved',
          amountMinor: 400n,
          discountMinor: 99n,
        });
      }
    });

    it('one user in parallel with distinct keys never passes the per-user limit', async () => {
      const { code } = await make({ perUserLimit: 2, maxRedemptions: 50 });
      const user = await bareUser('peruser');
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () => reserve(user, code)),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      const coupon = await couponRow(code);
      expect(coupon.claimedCount).toBe(2);
      const slots = await db.couponRedemption.findMany({
        where: { couponId: coupon.id, userId: user },
        select: { userSlot: true },
        orderBy: { userSlot: 'asc' },
      });
      expect(slots.map((s) => s.userSlot)).toEqual([1, 2]);
    });

    it('mixed: many users, several attempts each, per-user 1 and max M under contention', async () => {
      const M = 7;
      const { code } = await make({ maxRedemptions: M, perUserLimit: 1 });
      const users = await Promise.all(Array.from({ length: 10 }, (_, i) => bareUser(`mix${i}`)));
      const attempts = users.flatMap((u) => [reserve(u, code), reserve(u, code), reserve(u, code)]);
      const results = await Promise.allSettled(attempts);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(M);
      const coupon = await couponRow(code);
      expect(coupon.claimedCount).toBe(M);
      const perUser = await db.couponRedemption.groupBy({
        by: ['userId'],
        where: { couponId: coupon.id, status: { not: 'released' } },
        _count: { _all: true },
      });
      expect(perUser.every((g) => g._count._all === 1)).toBe(true);
    });

    it('the same idempotency key returns the same reservation, also concurrently', async () => {
      const { code } = await make({ maxRedemptions: 10 });
      const user = await bareUser('idem');
      const key = `checkout-${randomUUID()}`;
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => reserve(user, code, { idempotencyKey: key })),
      );
      const values = results
        .filter((r) => r.status === 'fulfilled')
        .map((r) => (r as PromiseFulfilledResult<BillingModule.CouponReservation>).value);
      expect(values.length).toBe(6);
      expect(new Set(values.map((v) => v.redemptionId)).size).toBe(1);
      expect((await couponRow(code)).claimedCount).toBe(1);
      // The same key for another coupon, or another user: refused as a reused key.
      const other = await make();
      await expect(reserve(user, other.code, { idempotencyKey: key })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      await expect(
        reserve(await bareUser('idem2'), code, { idempotencyKey: key }),
      ).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      // A canceled reservation gives its place back and its key cannot be revived.
      await db.$transaction((tx) => billing.releaseCouponReservationIn(tx, key));
      expect((await couponRow(code)).claimedCount).toBe(0);
      await expect(reserve(user, code, { idempotencyKey: key })).rejects.toMatchObject({
        code: 'COUPON_INVALID',
      });
    });

    it('the database alone refuses over-redemption and illegal changes', async () => {
      const { id: couponId, code } = await make({ maxRedemptions: 1, perUserLimit: 1 });
      const [a, b] = [await bareUser('dbg-a'), await bareUser('dbg-b')];
      const raw = (userId: string, slot = 1, key = `raw-${randomUUID()}`) =>
        db.couponRedemption.create({
          data: {
            couponId,
            userId,
            idempotencyKey: key,
            userSlot: slot,
            planKey: 'pro',
            interval: 'month',
            currency: 'USD',
            priceMinor: 499n,
            discountMinor: 99n,
            amountMinor: 400n,
            expiresAt: new Date(Date.now() + 30 * MINUTE),
          },
        });
      const first = await raw(a);
      await expect(raw(b)).rejects.toThrow(); // claimed_count CHECK: max 1
      await expect(raw(a, 2)).rejects.toThrow(); // user_slot above per_user_limit (trigger)
      expect((await couponRow(code)).claimedCount).toBe(1);
      // Second coupon with room: the same user slot twice is refused by the partial unique index.
      const roomy = await make({ maxRedemptions: 10, perUserLimit: 3 });
      await db.couponRedemption.create({
        data: { ...(await rawData(roomy.id, b)), userSlot: 1 },
      });
      await expect(
        db.couponRedemption.create({ data: { ...(await rawData(roomy.id, b)), userSlot: 1 } }),
      ).rejects.toThrow();
      // Forward-only status, immutable amounts, immutable terms, no deletes.
      await db.couponRedemption.update({
        where: { id: first.id },
        data: { status: 'redeemed', redeemedAt: new Date() },
      });
      await expect(
        db.couponRedemption.update({
          where: { id: first.id },
          data: {
            status: 'released',
            redeemedAt: null,
            releasedAt: new Date(),
            releaseReason: 'expired',
          },
        }),
      ).rejects.toThrow();
      await expect(
        db.couponRedemption.update({
          where: { id: first.id },
          data: { amountMinor: 1n, discountMinor: 498n },
        }),
      ).rejects.toThrow();
      await expect(
        db.coupon.update({ where: { id: couponId }, data: { maxRedemptions: 100 } }),
      ).rejects.toThrow();
      await expect(
        db.coupon.update({ where: { id: couponId }, data: { percentOff: 50 } }),
      ).rejects.toThrow();
      await expect(db.coupon.delete({ where: { id: couponId } })).rejects.toThrow();
      // A redemption must start reserved.
      await expect(
        db.couponRedemption.create({
          data: {
            ...(await rawData(roomy.id, a)),
            userSlot: 1,
            status: 'redeemed',
            redeemedAt: new Date(),
          },
        }),
      ).rejects.toThrow();
      // Codes are unique in their normalised form.
      await expect(
        db.coupon.create({
          data: { code, kind: 'percent', percentOff: 5, createdBy: 'x' },
        }),
      ).rejects.toThrow();
      await expect(
        db.coupon.create({
          data: { code: 'lower1', kind: 'percent', percentOff: 5, createdBy: 'x' },
        }),
      ).rejects.toThrow();
    });

    async function rawData(couponId: string, userId: string) {
      return {
        couponId,
        userId,
        idempotencyKey: `raw-${randomUUID()}`,
        userSlot: 1,
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
        priceMinor: 499n,
        discountMinor: 99n,
        amountMinor: 400n,
        expiresAt: new Date(Date.now() + 30 * MINUTE),
      };
    }
  });

  describe('settlement, expiry and the reconciliation', () => {
    it('a successful payment (webhook) redeems the coupon; a declined one releases its place', async () => {
      const { code } = await make({ maxRedemptions: 2 });
      const payer = await bareUser('settle-ok');
      const decliner = await bareUser('settle-no');
      const okKey = `checkout-${randomUUID()}`;
      const ok = await reserve(payer, code, { idempotencyKey: okKey });
      const okPay = await paymentFor(payer, okKey, Number(ok.amountMinor));
      expect(
        await db.$transaction((tx) =>
          billing.attachCouponPaymentIn(tx, {
            idempotencyKey: okKey,
            paymentId: okPay.row.id,
            userId: payer,
          }),
        ),
      ).toBe(true);
      await webhook(okPay.session.providerRef, 'payment.succeeded', Number(ok.amountMinor));
      expect(
        await db.couponRedemption.findUniqueOrThrow({ where: { id: ok.redemptionId } }),
      ).toMatchObject({
        status: 'redeemed',
        paymentId: okPay.row.id,
        releasedAt: null,
      });

      // Not linked by the checkout: found by the payment's idempotency key.
      const noKey = `checkout-${randomUUID()}`;
      const no = await reserve(decliner, code, { idempotencyKey: noKey });
      expect((await couponRow(code)).claimedCount).toBe(2);
      const noPay = await paymentFor(decliner, noKey, Number(no.amountMinor));
      await webhook(noPay.session.providerRef, 'payment.declined', Number(no.amountMinor));
      expect(
        await db.couponRedemption.findUniqueOrThrow({ where: { id: no.redemptionId } }),
      ).toMatchObject({
        status: 'released',
        releaseReason: 'payment_failed',
        paymentId: noPay.row.id,
      });
      // The place is back: someone else can reserve it; the redeemed one stays counted.
      expect((await couponRow(code)).claimedCount).toBe(1);
      await reserve(await bareUser('settle-next'), code);
      expect((await couponRow(code)).claimedCount).toBe(2);
      // A refund keeps the coupon redeemed (the coupon was used).
      await webhook(okPay.session.providerRef, 'payment.refunded', Number(ok.amountMinor));
      expect(
        (await db.couponRedemption.findUniqueOrThrow({ where: { id: ok.redemptionId } })).status,
      ).toBe('redeemed');
    });

    it('a pending payment confirmed by the reconciliation redeems its coupon', async () => {
      const { code } = await make();
      const user = await bareUser('settle-recon');
      const key = `checkout-${randomUUID()}`;
      const r = await reserve(user, code, { idempotencyKey: key });
      const { session, row, amount } = await paymentFor(
        user,
        key,
        Number(r.amountMinor),
        new Date(Date.now() - 20 * MINUTE),
      );
      await gateway.verifyReturn({
        idempotencyKey: `verify-${row.id}`,
        providerRef: session.providerRef,
        expectedAmount: amount,
      });
      const counts = await reconciler.reconcile(new Date());
      expect(counts.paymentsSettled).toBeGreaterThanOrEqual(1);
      expect(
        await db.couponRedemption.findUniqueOrThrow({ where: { id: r.redemptionId } }),
      ).toMatchObject({
        status: 'redeemed',
        paymentId: row.id,
      });
    });

    it('releases unpaid reservations after 30 minutes, keeps those with a pending payment', async () => {
      const { code } = await make({ maxRedemptions: 3 });
      const [u1, u2, u3] = [await bareUser('exp1'), await bareUser('exp2'), await bareUser('exp3')];
      const lonely = await reserve(u1, code);
      const pendingKey = `checkout-${randomUUID()}`;
      const pending = await reserve(u2, code, { idempotencyKey: pendingKey });
      await paymentFor(u2, pendingKey, Number(pending.amountMinor));
      const failedKey = `checkout-${randomUUID()}`;
      const failed = await reserve(u3, code, { idempotencyKey: failedKey });
      const failedPay = await paymentFor(u3, failedKey, Number(failed.amountMinor));
      // A status moved outside the settlement paths: the safety net still releases.
      await db.payment.update({ where: { id: failedPay.row.id }, data: { status: 'canceled' } });
      expect((await couponRow(code)).claimedCount).toBe(3);

      // Before the TTL nothing but the failed one goes.
      let counts = await reconciler.reconcile(new Date(Date.now() + 10 * MINUTE));
      expect(counts.couponsReleased).toBeGreaterThanOrEqual(1);
      expect(
        (await db.couponRedemption.findUniqueOrThrow({ where: { id: lonely.redemptionId } }))
          .status,
      ).toBe('reserved');
      expect(
        await db.couponRedemption.findUniqueOrThrow({ where: { id: failed.redemptionId } }),
      ).toMatchObject({
        status: 'released',
        releaseReason: 'payment_failed',
        paymentId: failedPay.row.id,
      });
      counts = await reconciler.reconcile(new Date(Date.now() + 31 * MINUTE));
      expect(counts.couponsReleased).toBeGreaterThanOrEqual(1);
      expect(
        await db.couponRedemption.findUniqueOrThrow({ where: { id: lonely.redemptionId } }),
      ).toMatchObject({
        status: 'released',
        releaseReason: 'expired',
      });
      expect(
        (await db.couponRedemption.findUniqueOrThrow({ where: { id: pending.redemptionId } }))
          .status,
      ).toBe('reserved');
      expect((await couponRow(code)).claimedCount).toBe(1);
    });
  });

  describe('privacy and administration', () => {
    it('exports the user’s own redemptions; deleting the account cascades and frees reserved places', async () => {
      const { code } = await make({ maxRedemptions: 5 });
      const user = await bareUser('export');
      const r = await reserve(user, code);
      const section = (await db.$transaction((tx) => exporter.collect(tx, user))) as {
        couponRedemptions: Record<string, unknown>[];
      };
      expect(section.couponRedemptions).toEqual([
        {
          id: r.redemptionId,
          code,
          status: 'reserved',
          plan: 'pro',
          interval: 'month',
          currency: 'USD',
          priceMinor: 499,
          discountMinor: 99,
          amountMinor: 400,
          paymentId: null,
          reservedAt: expect.any(String),
          expiresAt: expect.any(String),
          redeemedAt: null,
          releasedAt: null,
          releaseReason: null,
        },
      ]);
      expect(JSON.stringify(section)).not.toContain('checkout-');
      expect(exporter.tables).toMatchObject({ coupon_redemptions: 'included' });
      expect((await couponRow(code)).claimedCount).toBe(1);
      await db.user.delete({ where: { id: user } });
      expect(await db.couponRedemption.count({ where: { id: r.redemptionId } })).toBe(0);
      expect((await couponRow(code)).claimedCount).toBe(0);
    });

    it('admin create / deactivate are audited; codes are unique case-insensitively; listing counts', async () => {
      const code = newCode('ADM');
      const made = await billing.createCoupon(
        db,
        { code: code.toLowerCase(), percentOff: 15, planKeys: ['pro'], maxRedemptions: 3 },
        'alice@ops.example',
      );
      expect(made.code).toBe(code);
      await expect(
        billing.createCoupon(
          db,
          { code: `${code.slice(0, 2)}-${code.slice(2)}`, percentOff: 5 },
          'bob',
        ),
      ).rejects.toMatchObject({ code: 'code_taken' });
      await expect(
        billing.createCoupon(db, { code: newCode(), percentOff: 100 }, 'bob'),
      ).rejects.toMatchObject({
        code: 'invalid_input',
      });
      await expect(
        billing.createCoupon(db, { code: newCode(), percentOff: 10 }, '  '),
      ).rejects.toMatchObject({
        code: 'invalid_input',
      });
      const user = await bareUser('adm');
      await reserve(user, code);
      await billing.deactivateCoupon(db, code.toLowerCase(), 'carol@ops.example', 'campaign over');
      await expect(billing.deactivateCoupon(db, code, 'carol@ops.example')).rejects.toMatchObject({
        code: 'already_inactive',
      });
      const audit = await db.couponAuditEvent.findMany({
        where: { couponId: made.id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(audit.map((a) => [a.action, a.actor])).toEqual([
        ['created', 'alice@ops.example'],
        ['deactivated', 'carol@ops.example'],
      ]);
      expect(audit[0]!.details).toMatchObject({
        percentOff: 15,
        planKeys: ['pro'],
        maxRedemptions: 3,
      });
      expect(audit[1]!.details).toEqual({ reason: 'campaign over' });
      await expect(
        db.couponAuditEvent.update({ where: { id: audit[0]!.id }, data: { actor: 'mallory' } }),
      ).rejects.toThrow();
      await expect(db.couponAuditEvent.delete({ where: { id: audit[0]!.id } })).rejects.toThrow();
      // Deactivation is one-way; the coupon no longer reserves.
      await expect(
        db.coupon.update({ where: { id: made.id }, data: { active: true, deactivatedAt: null } }),
      ).rejects.toThrow();
      await expect(reserve(await bareUser('adm2'), code)).rejects.toMatchObject({
        code: 'COUPON_INVALID',
      });
      const listing = (await billing.listCoupons(db)).find((c) => c.code === code);
      expect(listing).toMatchObject({
        active: false,
        claimed: 1,
        redeemed: 0,
        createdBy: 'alice@ops.example',
      });
    });
  });
});
