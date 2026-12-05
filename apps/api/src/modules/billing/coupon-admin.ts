import { normalizeCouponCode } from '@habit/shared-validation';
import { PLAN_PRICE_INTERVALS } from '@habit/shared-types';
import { z } from 'zod';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PrismaClient } from '../../generated/prisma/client.js';

/**
 * Coupon administration (backlog P9-09, ADR-0081 §6). There is no admin role or admin HTTP
 * surface yet (Phase 10, `plans.write`-style RBAC), so coupons are managed by operators through
 * the `coupons` CLI (`pnpm --filter @habit/api coupons -- …`, see `src/cli/coupons.ts`) against
 * the database, and **every action writes a `coupon_audit_events` row** naming the operator
 * (`--actor`) in the same transaction. Terms never change after creation and coupons are never
 * deleted (database trigger): the only change is a one-way deactivation.
 */

export class CouponAdminError extends Error {
  constructor(
    readonly code: 'invalid_input' | 'code_taken' | 'not_found' | 'already_inactive',
    message: string,
  ) {
    super(message);
  }
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const actor = z.string().trim().min(1).max(120);

export const couponCreateSchema = z
  .strictObject({
    code: z.string().min(1).max(64),
    percentOff: z.int().min(1).max(99).optional(),
    amountOffIrr: z.int().positive().multipleOf(10).optional(),
    amountOffUsd: z.int().positive().optional(),
    planKeys: z
      .array(z.string().regex(/^[a-z][a-z0-9_]{1,31}$/))
      .max(16)
      .default([]),
    intervals: z.array(z.enum(PLAN_PRICE_INTERVALS)).max(3).default([]),
    validFrom: day.optional(),
    validUntil: day.optional(),
    maxRedemptions: z.int().min(1).max(1_000_000).optional(),
    perUserLimit: z.int().min(1).max(100).default(1),
    firstTimeOnly: z.boolean().default(false),
    description: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (v) =>
      (v.percentOff !== undefined) !==
      (v.amountOffIrr !== undefined || v.amountOffUsd !== undefined),
    { message: 'Give either percentOff or a fixed amount (amountOffIrr and/or amountOffUsd).' },
  )
  .refine((v) => !v.validFrom || !v.validUntil || v.validUntil >= v.validFrom, {
    message: 'validUntil must not be before validFrom.',
  });
export type CouponCreateInput = z.input<typeof couponCreateSchema>;

type Db = PrismaClient | DatabaseTransaction;

/** Creates a coupon and its `created` audit row in one transaction. Returns its id and code. */
export async function createCoupon(
  db: PrismaClient,
  input: CouponCreateInput,
  actorName: string,
): Promise<{ id: string; code: string }> {
  const parsedActor = actor.safeParse(actorName);
  if (!parsedActor.success) throw new CouponAdminError('invalid_input', 'An actor is required.');
  const parsed = couponCreateSchema.safeParse(input);
  if (!parsed.success) {
    throw new CouponAdminError(
      'invalid_input',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
    );
  }
  const v = parsed.data;
  const code = normalizeCouponCode(v.code);
  if (code === null) {
    throw new CouponAdminError('invalid_input', 'code: 4–32 letters or digits.');
  }
  return db.$transaction(async (tx) => {
    const taken = await tx.coupon.findUnique({ where: { code }, select: { id: true } });
    if (taken) throw new CouponAdminError('code_taken', 'That code already exists.');
    const coupon = await tx.coupon.create({
      data: {
        code,
        kind: v.percentOff !== undefined ? 'percent' : 'fixed',
        percentOff: v.percentOff ?? null,
        amountOffIrr: v.amountOffIrr === undefined ? null : BigInt(v.amountOffIrr),
        amountOffUsd: v.amountOffUsd === undefined ? null : BigInt(v.amountOffUsd),
        planKeys: [...new Set(v.planKeys)],
        intervals: [...new Set(v.intervals)],
        validFrom: v.validFrom ? new Date(`${v.validFrom}T00:00:00Z`) : null,
        validUntil: v.validUntil ? new Date(`${v.validUntil}T00:00:00Z`) : null,
        maxRedemptions: v.maxRedemptions ?? null,
        perUserLimit: v.perUserLimit,
        firstTimeOnly: v.firstTimeOnly,
        description: v.description ?? null,
        createdBy: parsedActor.data,
      },
      select: { id: true, code: true },
    });
    await tx.couponAuditEvent.create({
      data: {
        couponId: coupon.id,
        action: 'created',
        actor: parsedActor.data,
        details: {
          kind: v.percentOff !== undefined ? 'percent' : 'fixed',
          percentOff: v.percentOff ?? null,
          amountOffIrr: v.amountOffIrr ?? null,
          amountOffUsd: v.amountOffUsd ?? null,
          planKeys: [...new Set(v.planKeys)],
          intervals: [...new Set(v.intervals)],
          validFrom: v.validFrom ?? null,
          validUntil: v.validUntil ?? null,
          maxRedemptions: v.maxRedemptions ?? null,
          perUserLimit: v.perUserLimit,
          firstTimeOnly: v.firstTimeOnly,
        },
      },
    });
    return coupon;
  });
}

/** Deactivates a coupon (one-way) and writes its `deactivated` audit row. */
export async function deactivateCoupon(
  db: PrismaClient,
  codeInput: string,
  actorName: string,
  reason?: string,
  now: Date = new Date(),
): Promise<{ id: string; code: string }> {
  const parsedActor = actor.safeParse(actorName);
  if (!parsedActor.success) throw new CouponAdminError('invalid_input', 'An actor is required.');
  const code = normalizeCouponCode(codeInput);
  if (code === null) throw new CouponAdminError('not_found', 'No such coupon.');
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; active: boolean }[]>`
      SELECT id, active FROM coupons WHERE code = ${code} FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new CouponAdminError('not_found', 'No such coupon.');
    if (!row.active) throw new CouponAdminError('already_inactive', 'Already deactivated.');
    await tx.coupon.update({ where: { id: row.id }, data: { active: false, deactivatedAt: now } });
    await tx.couponAuditEvent.create({
      data: {
        couponId: row.id,
        action: 'deactivated',
        actor: parsedActor.data,
        details: { reason: reason?.trim().slice(0, 200) || null },
        occurredAt: now,
      },
    });
    return { id: row.id, code };
  });
}

export interface CouponListing {
  code: string;
  kind: string;
  percentOff: number | null;
  amountOffIrr: number | null;
  amountOffUsd: number | null;
  planKeys: string[];
  intervals: string[];
  validFrom: string | null;
  validUntil: string | null;
  maxRedemptions: number | null;
  perUserLimit: number;
  firstTimeOnly: boolean;
  active: boolean;
  claimed: number;
  redeemed: number;
  createdBy: string;
  createdAt: string;
}

/** Every coupon with its places held (`claimed`) and redeemed counts, newest first. */
export async function listCoupons(db: Db): Promise<CouponListing[]> {
  const coupons = await db.coupon.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const redeemed = await db.couponRedemption.groupBy({
    by: ['couponId'],
    where: { status: 'redeemed' },
    _count: { _all: true },
  });
  const byCoupon = new Map(redeemed.map((r) => [r.couponId, r._count._all]));
  return coupons.map((c) => ({
    code: c.code,
    kind: c.kind,
    percentOff: c.percentOff,
    amountOffIrr: c.amountOffIrr === null ? null : Number(c.amountOffIrr),
    amountOffUsd: c.amountOffUsd === null ? null : Number(c.amountOffUsd),
    planKeys: c.planKeys,
    intervals: c.intervals,
    validFrom: c.validFrom?.toISOString().slice(0, 10) ?? null,
    validUntil: c.validUntil?.toISOString().slice(0, 10) ?? null,
    maxRedemptions: c.maxRedemptions,
    perUserLimit: c.perUserLimit,
    firstTimeOnly: c.firstTimeOnly,
    active: c.active,
    claimed: c.claimedCount,
    redeemed: byCoupon.get(c.id) ?? 0,
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
  }));
}
