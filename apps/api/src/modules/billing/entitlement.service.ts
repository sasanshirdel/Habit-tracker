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
  UserEntitlements,
  pickCurrentAssignment,
  resolveEntitlements,
} from './entitlements.js';
import { planNames } from './plan-catalog.service.js';

type Db = DatabaseTransaction | PrismaService;

/**
 * Resolves what a user's plan grants (backlog P9-01, ADR-0074): current assignment → its plan
 * version → that version's entitlements; no assignment in force → the published version of
 * `free`; no published `free` → everything closed. Read-only: nothing is written on read, and no
 * route enforces a limit yet (that is P9-02, #78).
 *
 * `forRequest(key, …)` memoises one resolution per request object (a `WeakMap` keyed by the
 * request's principal), so several checks in one request read the database once.
 */
@Injectable()
export class EntitlementService {
  private readonly perRequest = new WeakMap<object, Promise<UserEntitlements>>();

  constructor(private readonly prisma: PrismaService) {}

  async resolve(
    userId: string,
    now: Date = new Date(),
    db: Db = this.prisma,
  ): Promise<UserEntitlements> {
    const rows = await db.userPlanAssignment.findMany({
      where: { userId, status: { not: 'expired' }, startsAt: { lte: now } },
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
}
