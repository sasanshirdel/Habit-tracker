import {
  DEFAULT_PLAN_KEY,
  ENTITLEMENT_DEFINITIONS,
  ENTITLEMENT_KEYS,
  type BooleanEntitlementKey,
  type EntitlementKey,
  type LimitEntitlementKey,
  type PlanAssignmentSource,
  type PlanAssignmentStatus,
  type PlanEntitlementView,
  type PlanNames,
  type PlanRenewalMode,
} from '@habit/shared-types';

/**
 * Pure plan resolution (backlog P9-01, ADR-0074): which assignment is current, and what a plan
 * version grants. No database, no clock of its own — the caller passes `now`.
 */

/** An assignment row as resolution needs it. */
export interface AssignmentLike {
  id: string;
  planVersionId: string;
  status: PlanAssignmentStatus;
  source: PlanAssignmentSource;
  startsAt: Date;
  endsAt: Date | null;
  createdAt: Date;
  /** P9-03: the grace cutoff of a `past_due` / `grace` subscription. */
  graceEndsAt?: Date | null;
  /** P9-03: `manual` when absent. */
  renewal?: PlanRenewalMode | string;
}

/** States that never grant a plan (P9-03, ADR-0076): over, withdrawn or on hold. */
export const NON_GRANTING_STATUSES: readonly PlanAssignmentStatus[] = [
  'expired',
  'refunded',
  'suspended',
];

/** An entitlement row as stored (`limitValue` may be a bigint from the database). */
export interface EntitlementRowLike {
  key: string;
  kind: string;
  boolValue: boolean | null;
  limitValue: bigint | number | null;
}

/**
 * The assignment in force at `now`, or null (→ the default plan):
 * - `active` / `trial`: from `startsAt` until `endsAt` (open-ended when null);
 * - `canceled`: keeps its plan until `endsAt` (cancel at period end); one with no end is over;
 * - `past_due` / `grace` (P9-03): keep the plan until `graceEndsAt` (the cutoff), although the
 *   period has ended; without a cutoff they are over;
 * - `expired`, `refunded`, `suspended`: never.
 * Several in force (an admin grant over a trial, say): the latest `startsAt`, then `createdAt`.
 */
export function pickCurrentAssignment<A extends AssignmentLike>(
  rows: readonly A[],
  now: Date,
): A | null {
  const t = now.getTime();
  const inForce = rows.filter((row) => {
    if (NON_GRANTING_STATUSES.includes(row.status)) return false;
    if (row.startsAt.getTime() > t) return false;
    if (row.status === 'past_due' || row.status === 'grace') {
      return row.graceEndsAt != null && row.graceEndsAt.getTime() > t;
    }
    if (row.status === 'canceled' && row.endsAt === null) return false;
    return row.endsAt === null || row.endsAt.getTime() > t;
  });
  inForce.sort(
    (a, b) =>
      b.startsAt.getTime() - a.startsAt.getTime() ||
      b.createdAt.getTime() - a.createdAt.getTime() ||
      (a.id < b.id ? 1 : -1),
  );
  return inForce[0] ?? null;
}

function toLimit(value: bigint | number | null): number | null {
  if (value === null) return null;
  const n = typeof value === 'bigint' ? Number(value) : value;
  // Stored ≥ 0 (CHECK); clamp anything beyond exact integers instead of losing precision.
  return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
}

/**
 * Every known entitlement for a version's rows, in `ENTITLEMENT_KEYS` order. A key missing from
 * the version — or stored with the wrong kind — resolves closed: `false` / limit `0`. Unknown
 * keys in the database are ignored.
 */
export function resolveEntitlements(rows: readonly EntitlementRowLike[]): PlanEntitlementView[] {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return ENTITLEMENT_KEYS.map((key) => {
    const kind = ENTITLEMENT_DEFINITIONS[key];
    const row = byKey.get(key);
    const matches = row !== undefined && row.kind === kind;
    if (kind === 'boolean') {
      return { key, kind, enabled: matches ? row.boolValue === true : false, limit: null };
    }
    return { key, kind, enabled: null, limit: matches ? toLimit(row.limitValue) : 0 };
  });
}

/** What one user may do, resolved once (keep it for the request). */
export class UserEntitlements {
  private readonly byKey: ReadonlyMap<string, PlanEntitlementView>;

  constructor(
    readonly plan: { key: string; names: PlanNames; version: number } | null,
    readonly assignment: AssignmentLike | null,
    readonly entitlements: readonly PlanEntitlementView[],
  ) {
    this.byKey = new Map(entitlements.map((e) => [e.key, e]));
  }

  /** A boolean entitlement; `false` when missing. */
  can(key: BooleanEntitlementKey): boolean {
    return this.byKey.get(key)?.enabled === true;
  }

  /** A limit; `null` = unlimited, `0` when missing. */
  limit(key: LimitEntitlementKey): number | null {
    const found = this.byKey.get(key);
    return found === undefined ? 0 : found.limit;
  }

  /** Whether `current` items leave room for one more under `key`. */
  allowsAnother(key: LimitEntitlementKey, current: number): boolean {
    const max = this.limit(key);
    return max === null || current < max;
  }

  /** True when the user is on the default plan (no assignment in force). */
  get isDefault(): boolean {
    return this.assignment === null;
  }
}

/** No plan could be resolved (the catalog has no published default): everything closed. */
export const CLOSED_ENTITLEMENTS = (): UserEntitlements =>
  new UserEntitlements(null, null, resolveEntitlements([]));

export function isEntitlementKey(key: string): key is EntitlementKey {
  return Object.hasOwn(ENTITLEMENT_DEFINITIONS, key);
}

export { DEFAULT_PLAN_KEY };
