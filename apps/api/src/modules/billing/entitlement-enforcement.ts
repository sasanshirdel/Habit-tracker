import { HttpStatus } from '@nestjs/common';
import type {
  BooleanEntitlementKey,
  EntitlementErrorDetails,
  EntitlementKey,
  LimitEntitlementKey,
} from '@habit/shared-types';
import { ApiException } from '../../common/index.js';
import type { DatabaseTransaction, PrismaService } from '../../database/index.js';
import type { UserEntitlements } from './entitlements.js';

/**
 * The one place entitlements are enforced (backlog P9-02, ADR-0075). Feature flags are checked by
 * `@RequiresEntitlement(key)` (a guard over `EntitlementService.forRequest`); count limits by
 * `EntitlementService.assertWithinLimit` / `enforceActiveLimitIn`, which lock, count and decide
 * inside the caller's transaction. Nothing here trusts a value sent by the client: the plan is
 * read from the database and the count is taken by the server.
 */

/** 403 `ENTITLEMENT_REQUIRED`: the user's plan does not include a feature. */
export function entitlementRequiredError(key: BooleanEntitlementKey): ApiException {
  const details: EntitlementErrorDetails = { key, limit: null, current: null };
  return new ApiException(
    HttpStatus.FORBIDDEN,
    'ENTITLEMENT_REQUIRED',
    'Your plan does not include this feature.',
    details,
  );
}

/** 403 `ENTITLEMENT_LIMIT`: one more would pass the plan's limit. */
export function entitlementLimitError(
  key: LimitEntitlementKey,
  limit: number,
  current: number,
): ApiException {
  const details: EntitlementErrorDetails = { key, limit, current };
  return new ApiException(
    HttpStatus.FORBIDDEN,
    'ENTITLEMENT_LIMIT',
    'Your plan limit for this is reached.',
    details,
  );
}

/** Throws `ENTITLEMENT_REQUIRED` unless the feature is on. */
export function checkFeature(entitlements: UserEntitlements, key: BooleanEntitlementKey): void {
  if (!entitlements.can(key)) throw entitlementRequiredError(key);
}

/**
 * Throws `ENTITLEMENT_LIMIT` unless `current` items leave room for one more. Only adding is ever
 * refused: a user already above the limit (grandfathered, ADR-0075 §4) keeps, reads, edits,
 * archives and deletes everything.
 */
export function checkLimit(
  entitlements: UserEntitlements,
  key: LimitEntitlementKey,
  current: number,
): void {
  if (!Number.isSafeInteger(current) || current < 0) throw new RangeError('Invalid count');
  const max = entitlements.limit(key);
  if (max !== null && current >= max) throw entitlementLimitError(key, max, current);
}

/** The count limits enforced on create (the AI monthly limits are enforced by `AiGateway`). */
export type CountedEntitlementKey = Extract<
  LimitEntitlementKey,
  'habits.active.max' | 'goals.active.max'
>;

/**
 * How each counted limit is counted — the same definitions `GET /account/plan` shows. Active
 * habits: not archived, not deleted. Active goals: not archived, not deleted, not completed or
 * abandoned.
 */
export const ENTITLEMENT_COUNTERS: Readonly<
  Record<
    CountedEntitlementKey,
    (db: DatabaseTransaction | PrismaService, userId: string) => Promise<number>
  >
> = {
  'habits.active.max': (db, userId) =>
    db.habit.count({ where: { userId, archivedAt: null, deletedAt: null } }),
  'goals.active.max': (db, userId) =>
    db.goal.count({
      where: {
        userId,
        archivedAt: null,
        deletedAt: null,
        status: { notIn: ['completed', 'abandoned'] },
      },
    }),
};

/**
 * Serialises every writer that could add to one user's count under `key` until the transaction
 * ends (`pg_advisory_xact_lock`), so two parallel creates can never both take the last slot. It is
 * always the **last** lock a writer takes (after the module's own list or row locks), so it can
 * never take part in a lock cycle.
 */
export async function lockEntitlement(
  tx: DatabaseTransaction,
  userId: string,
  key: EntitlementKey,
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1 AS locked FROM (
      SELECT pg_advisory_xact_lock(hashtextextended(${`entitlement:${key}:${userId}`}, 0))
    ) AS l`;
}
