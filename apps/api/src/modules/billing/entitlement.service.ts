import { Injectable } from '@nestjs/common';
import {
  DEFAULT_PLAN_KEY,
  type BooleanEntitlementKey,
  type LimitEntitlementKey,
  type PlanAssignmentSource,
  type PlanAssignmentStatus,
} from '@habit/shared-types';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import {
  CLOSED_ENTITLEMENTS,
  NON_GRANTING_STATUSES,
  UserEntitlements,
  pickCurrentAssignment,
  resolveEntitlements,
} from './entitlements.js';
import {
  ENTITLEMENT_COUNTERS,
  checkFeature,
  checkLimit,
  lockEntitlement,
  type CountedEntitlementKey,
} from './entitlement-enforcement.js';
import { planNames } from './plan-catalog.service.js';

type Db = DatabaseTransaction | PrismaService;

/**
 * What a user's plan grants at `now` (ADR-0074 §5): current assignment → its plan version → that
 * version's entitlements; no assignment in force → the published version of `free`; no published
 * `free` → everything closed. Read-only. Pass a transaction to read inside it.
 */
export async function resolveUserEntitlements(
  db: Db,
  userId: string,
  now: Date = new Date(),
): Promise<UserEntitlements> {
  const rows = await db.userPlanAssignment.findMany({
    where: { userId, status: { notIn: [...NON_GRANTING_STATUSES] }, startsAt: { lte: now } },
    include: {
      planVersion: { include: { plan: true, entitlements: true } },
    },
  });
  const current = pickCurrentAssignment(
    rows.map((r) => ({
      ...r,
      status: r.status as PlanAssignmentStatus,
      source: r.source as PlanAssignmentSource,
    })),
    now,
  );
  if (current) {
    const v = current.planVersion;
    return new UserEntitlements(
      { key: v.plan.key, names: planNames(v.plan.names), version: v.version },
      current,
      resolveEntitlements(v.entitlements),
    );
  }
  const fallback = await db.planVersion.findFirst({
    where: { status: 'published', plan: { key: DEFAULT_PLAN_KEY } },
    include: { plan: true, entitlements: true },
  });
  if (!fallback) return CLOSED_ENTITLEMENTS();
  return new UserEntitlements(
    { key: fallback.plan.key, names: planNames(fallback.plan.names), version: fallback.version },
    null,
    resolveEntitlements(fallback.entitlements),
  );
}

/**
 * The count-limit check every create path runs inside its own transaction (P9-02, ADR-0075):
 * takes the user's entitlement lock for `key` (after the caller's own locks), counts the user's
 * active items **in the transaction** (so items the same transaction already added count too),
 * resolves the plan in the transaction and throws 403 `ENTITLEMENT_LIMIT` when one more would
 * pass the limit. Call it before inserting (or re-activating) one item.
 */
export async function enforceActiveLimitIn(
  tx: DatabaseTransaction,
  userId: string,
  key: CountedEntitlementKey,
  now: Date = new Date(),
): Promise<void> {
  await lockEntitlement(tx, userId, key);
  const entitlements = await resolveUserEntitlements(tx, userId, now);
  if (entitlements.limit(key) === null) return; // unlimited: no count needed
  checkLimit(entitlements, key, await ENTITLEMENT_COUNTERS[key](tx, userId));
}

/**
 * Resolves and enforces what a user's plan grants (backlog P9-01 / P9-02, ADR-0074 / ADR-0075).
 *
 * `forRequest(key, …)` memoises one resolution per request object (a `WeakMap` keyed by the
 * request's principal), so several checks in one request read the database once. The
 * `@RequiresEntitlement(key)` guard uses it for feature flags; count limits go through
 * `assertWithinLimit` / `enforceActiveLimitIn`.
 */
@Injectable()
export class EntitlementService {
  private readonly perRequest = new WeakMap<object, Promise<UserEntitlements>>();

  constructor(private readonly prisma: PrismaService) {}

  resolve(userId: string, now: Date = new Date(), db: Db = this.prisma): Promise<UserEntitlements> {
    return resolveUserEntitlements(db, userId, now);
  }

  /** One resolution per request: pass the request's principal (or any per-request object). */
  forRequest(requestKey: object, userId: string): Promise<UserEntitlements> {
    let found = this.perRequest.get(requestKey);
    if (!found) {
      found = this.resolve(userId);
      this.perRequest.set(requestKey, found);
      // A failed read is not cached.
      void found.catch(() => this.perRequest.delete(requestKey));
    }
    return found;
  }

  async can(userId: string, key: BooleanEntitlementKey): Promise<boolean> {
    return (await this.resolve(userId)).can(key);
  }

  async limit(userId: string, key: LimitEntitlementKey): Promise<number | null> {
    return (await this.resolve(userId)).limit(key);
  }

  /** Throws 403 `ENTITLEMENT_REQUIRED` unless the user's plan includes the feature. */
  async assertFeature(userId: string, key: BooleanEntitlementKey, db: Db = this.prisma) {
    checkFeature(await this.resolve(userId, new Date(), db), key);
  }

  /**
   * Throws 403 `ENTITLEMENT_LIMIT` when `currentCount` items leave no room for one more under
   * `key`. `currentCount` must be counted by the server (inside the caller's transaction, under
   * `lockEntitlement`, for a race-free check — or use `enforceActiveLimitIn`).
   */
  async assertWithinLimit(
    userId: string,
    key: LimitEntitlementKey,
    currentCount: number,
    db: Db = this.prisma,
  ): Promise<void> {
    checkLimit(await this.resolve(userId, new Date(), db), key, currentCount);
  }
}
