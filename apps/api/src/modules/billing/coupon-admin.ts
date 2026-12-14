import { normalizeCouponCode } from '@habit/shared-validation';
import { PLAN_PRICE_INTERVALS } from '@habit/shared-types';
import { z } from 'zod';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PrismaClient } from '../../generated/prisma/client.js';

/**
 * Coupon administration (backlog P9-09, ADR-0081 §6). Operators use the `coupons` CLI
 * (`pnpm --filter @habit/api coupons -- …`, see `src/cli/coupons.ts`) against the database, and
 * **every action writes a `coupon_audit_events` row** naming the operator (`--actor`) in the same
 * transaction. Since P10-08 part 2 (ADR-0095) the admin API creates and deactivates coupons
 * through the same functions (`parseCouponTerms`, `insertCouponIn`, `deactivateCouponIn`), adding
 * its admin audit record in the same transaction. Terms never change after creation and coupons
 * are never deleted (database trigger): the only change is a one-way deactivation.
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

/** Coupon terms after validation and normalisation (the code upper-case ASCII). */
export interface CouponTerms {
  code: string;
  kind: 'percent' | 'fixed';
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
  description: string | null;
}

/** Validates and normalises coupon terms (CLI and admin API), or throws `invalid_input`. */
export function parseCouponTerms(input: CouponCreateInput): CouponTerms {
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
  return {
    code,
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
    description: v.description ?? null,
  };
}

/**
 * Inserts a coupon and its `created` audit row inside the caller's transaction (the admin API
 * adds its own admin audit record in the same transaction). Throws `code_taken`.
 */
export async function insertCouponIn(
  tx: DatabaseTransaction,
  terms: CouponTerms,
  actorName: string,
  extraDetails: Record<string, string> = {},
): Promise<{ id: string; code: string }> {
  const taken = await tx.coupon.findUnique({ where: { code: terms.code }, select: { id: true } });
  if (taken) throw new CouponAdminError('code_taken', 'That code already exists.');
  const coupon = await tx.coupon.create({
    data: {
      code: terms.code,
      kind: terms.kind,
      percentOff: terms.percentOff,
      amountOffIrr: terms.amountOffIrr === null ? null : BigInt(terms.amountOffIrr),
      amountOffUsd: terms.amountOffUsd === null ? null : BigInt(terms.amountOffUsd),
      planKeys: terms.planKeys,
      intervals: terms.intervals,
      validFrom: terms.validFrom ? new Date(`${terms.validFrom}T00:00:00Z`) : null,
      validUntil: terms.validUntil ? new Date(`${terms.validUntil}T00:00:00Z`) : null,
      maxRedemptions: terms.maxRedemptions,
      perUserLimit: terms.perUserLimit,
      firstTimeOnly: terms.firstTimeOnly,
      description: terms.description,
      createdBy: actorName,
    },
    select: { id: true, code: true },
  });
  await tx.couponAuditEvent.create({
    data: {
      couponId: coupon.id,
      action: 'created',
      actor: actorName,
      details: {
        kind: terms.kind,
        percentOff: terms.percentOff,
        amountOffIrr: terms.amountOffIrr,
        amountOffUsd: terms.amountOffUsd,
        planKeys: terms.planKeys,
        intervals: terms.intervals,
        validFrom: terms.validFrom,
        validUntil: terms.validUntil,
        maxRedemptions: terms.maxRedemptions,
        perUserLimit: terms.perUserLimit,
        firstTimeOnly: terms.firstTimeOnly,
        ...extraDetails,
      },
    },
  });
  return coupon;
}

/** Creates a coupon and its `created` audit row in one transaction. Returns its id and code. */
export async function createCoupon(
  db: PrismaClient,
  input: CouponCreateInput,
  actorName: string,
): Promise<{ id: string; code: string }> {
  const parsedActor = actor.safeParse(actorName);
  if (!parsedActor.success) throw new CouponAdminError('invalid_input', 'An actor is required.');
  const terms = parseCouponTerms(input);
  return db.$transaction((tx) => insertCouponIn(tx, terms, parsedActor.data));
}

/**
 * Deactivates the coupon with this id (one-way) under a row lock inside the caller's transaction
 * and writes its `deactivated` audit row. `changed: false` when it was already inactive (nothing
 * written). Throws `not_found`.
 */
export async function deactivateCouponIn(
  tx: DatabaseTransaction,
  couponId: string,
  actorName: string,
  reason: string | undefined,
  now: Date,
): Promise<{ id: string; code: string; changed: boolean }> {
  const rows = await tx.$queryRaw<{ id: string; code: string; active: boolean }[]>`
    SELECT id, code, active FROM coupons WHERE id = ${couponId}::uuid FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new CouponAdminError('not_found', 'No such coupon.');
  if (!row.active) return { id: row.id, code: row.code, changed: false };
  await tx.coupon.update({ where: { id: row.id }, data: { active: false, deactivatedAt: now } });
  await tx.couponAuditEvent.create({
    data: {
      couponId: row.id,
      action: 'deactivated',
      actor: actorName,
      details: { reason: reason?.trim().slice(0, 200) || null },
      occurredAt: now,
    },
  });
  return { id: row.id, code: row.code, changed: true };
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
    const found = await tx.coupon.findUnique({ where: { code }, select: { id: true } });
    if (!found) throw new CouponAdminError('not_found', 'No such coupon.');
    const result = await deactivateCouponIn(tx, found.id, parsedActor.data, reason, now);
    if (!result.changed) throw new CouponAdminError('already_inactive', 'Already deactivated.');
    return { id: result.id, code: result.code };
  });
}

export interface CouponListing {
  id: string;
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
  description: string | null;
  createdBy: string;
  createdAt: string;
  deactivatedAt: string | null;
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
    id: c.id,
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
    description: c.description,
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
    deactivatedAt: c.deactivatedAt?.toISOString() ?? null,
  }));
}
