import { readFileSync } from 'node:fs';
import {
  ENTITLEMENT_DEFINITIONS,
  ENTITLEMENT_KEYS,
  type AccountPlan,
  type CatalogPlan,
  type PlanCatalog,
  type PlanEntitlementView,
  type PlanPriceView,
} from '@habit/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  accountPlanSchema,
  catalogPlanSchema,
  planCatalogSchema,
  planEntitlementSchema,
  planPriceSchema,
} from './billing.schemas.js';
import {
  CLOSED_ENTITLEMENTS,
  UserEntitlements,
  isEntitlementKey,
  pickCurrentAssignment,
  resolveEntitlements,
  type AssignmentLike,
} from './entitlements.js';
import { PLAN_CATALOG_SEED } from './plan-catalog.seed.js';
import { planNames, toPriceView } from './plan-catalog.service.js';

const NOW = new Date('2026-12-26T12:00:00Z');
const at = (iso: string) => new Date(iso);
let seq = 0;
const assignment = (over: Partial<AssignmentLike>): AssignmentLike => ({
  id: `a${++seq}`,
  planVersionId: 'v-pro',
  status: 'active',
  source: 'admin',
  startsAt: at('2026-12-01T00:00:00Z'),
  endsAt: null,
  createdAt: at('2026-12-01T00:00:00Z'),
  ...over,
});

describe('plans and entitlements (P9-01, ADR-0074)', () => {
  it('response schemas mirror @habit/shared-types', () => {
    expectTypeOf<z.output<typeof planEntitlementSchema>>().toEqualTypeOf<PlanEntitlementView>();
    expectTypeOf<z.output<typeof planPriceSchema>>().toEqualTypeOf<PlanPriceView>();
    expectTypeOf<z.output<typeof catalogPlanSchema>>().toEqualTypeOf<CatalogPlan>();
    expectTypeOf<z.output<typeof planCatalogSchema>>().toEqualTypeOf<PlanCatalog>();
    expectTypeOf<z.output<typeof accountPlanSchema>>().toEqualTypeOf<AccountPlan>();
  });

  describe('pickCurrentAssignment', () => {
    it('no rows → null (the default free plan)', () => {
      expect(pickCurrentAssignment([], NOW)).toBeNull();
    });

    it('active and trial count inside their period only', () => {
      const future = assignment({ startsAt: at('2027-01-01T00:00:00Z') });
      const ended = assignment({ endsAt: at('2026-12-26T12:00:00Z') });
      expect(pickCurrentAssignment([future, ended], NOW)).toBeNull();
      const trial = assignment({ status: 'trial', endsAt: at('2026-12-27T00:00:00Z') });
      expect(pickCurrentAssignment([future, ended, trial], NOW)).toBe(trial);
    });

    it('canceled keeps the plan until its end; with no end or expired it is over', () => {
      const until = assignment({ status: 'canceled', endsAt: at('2027-01-01T00:00:00Z') });
      expect(pickCurrentAssignment([until], NOW)).toBe(until);
      expect(pickCurrentAssignment([assignment({ status: 'canceled' })], NOW)).toBeNull();
      expect(pickCurrentAssignment([assignment({ status: 'expired' })], NOW)).toBeNull();
    });

    it('several in force: latest start wins, then latest created', () => {
      const older = assignment({ startsAt: at('2026-11-01T00:00:00Z') });
      const newer = assignment({
        startsAt: at('2026-12-10T00:00:00Z'),
        status: 'canceled',
        endsAt: at('2027-02-01T00:00:00Z'),
      });
      expect(pickCurrentAssignment([older, newer], NOW)).toBe(newer);
      const sameStartLater = assignment({
        startsAt: newer.startsAt,
        createdAt: at('2026-12-11T00:00:00Z'),
      });
      expect(pickCurrentAssignment([newer, sameStartLater], NOW)).toBe(sameStartLater);
    });
  });

  describe('resolveEntitlements', () => {
    it('lists every known key in order and resolves missing ones closed', () => {
      const out = resolveEntitlements([]);
      expect(out.map((e) => e.key)).toEqual(ENTITLEMENT_KEYS);
      for (const e of out) {
        if (e.kind === 'boolean')
          expect(e).toEqual({ key: e.key, kind: 'boolean', enabled: false, limit: null });
        else expect(e).toEqual({ key: e.key, kind: 'limit', enabled: null, limit: 0 });
      }
    });

    it('reads stored values, bigint limits, null = unlimited; ignores unknown keys and wrong kinds', () => {
      const out = resolveEntitlements([
        { key: 'habits.active.max', kind: 'limit', boolValue: null, limitValue: 10n },
        { key: 'goals.active.max', kind: 'limit', boolValue: null, limitValue: null },
        { key: 'ai.coach', kind: 'boolean', boolValue: true, limitValue: null },
        { key: 'analytics.advanced', kind: 'limit', boolValue: null, limitValue: 5n },
        { key: 'not.a.key', kind: 'boolean', boolValue: true, limitValue: null },
      ]);
      const ents = new UserEntitlements(null, null, out);
      expect(ents.limit('habits.active.max')).toBe(10);
      expect(ents.limit('goals.active.max')).toBeNull();
      expect(ents.can('ai.coach')).toBe(true);
      expect(ents.can('analytics.advanced')).toBe(false);
      expect(out.some((e) => e.key === 'not.a.key')).toBe(false);
      expect(ents.allowsAnother('habits.active.max', 9)).toBe(true);
      expect(ents.allowsAnother('habits.active.max', 10)).toBe(false);
      expect(ents.allowsAnother('goals.active.max', 1_000_000)).toBe(true);
    });

    it('huge stored limits clamp to a safe integer', () => {
      const [first] = resolveEntitlements([
        { key: 'habits.active.max', kind: 'limit', boolValue: null, limitValue: 2n ** 62n },
      ]);
      expect(first!.limit).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('with no plan at all everything is closed', () => {
      const closed = CLOSED_ENTITLEMENTS();
      expect(closed.plan).toBeNull();
      expect(closed.isDefault).toBe(true);
      expect(closed.can('ai.coach')).toBe(false);
      expect(closed.limit('habits.active.max')).toBe(0);
    });
  });

  it('entitlement keys follow the stored key format', () => {
    for (const key of ENTITLEMENT_KEYS) {
      expect(key).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/);
      expect(isEntitlementKey(key)).toBe(true);
    }
    expect(isEntitlementKey('toString')).toBe(false);
  });

  it('the seed constant defines every entitlement with the right kind, and mirrors the migration', () => {
    const sql = readFileSync(
      new URL(
        '../../../prisma/migrations/20261226090000_plans_entitlements/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const seed = sql.slice(sql.indexOf('-- seed:begin'), sql.indexOf('-- seed:end'));
    expect(seed.length).toBeGreaterThan(0);
    for (const plan of PLAN_CATALOG_SEED) {
      expect(Object.keys(plan.entitlements).sort()).toEqual([...ENTITLEMENT_KEYS].sort());
      expect(seed).toContain(
        `'${plan.key}', '{"en": "${plan.names.en}", "fa": "${plan.names.fa}"}', ${plan.sortOrder},`,
      );
      for (const [key, value] of Object.entries(plan.entitlements)) {
        const kind = ENTITLEMENT_DEFINITIONS[key as keyof typeof ENTITLEMENT_DEFINITIONS];
        expect(
          kind === 'boolean'
            ? typeof value === 'boolean'
            : value === null || Number.isSafeInteger(value),
        ).toBe(true);
        const row = new RegExp(
          `\\('${plan.key}', '${key.replace(/\./g, '\\.')}', '${kind}', (NULL|true|false)(::boolean)?, (NULL|\\d+)(::bigint)?\\)`,
        ).exec(seed);
        expect(row, `${plan.key} ${key}`).not.toBeNull();
        const stored =
          kind === 'boolean' ? row![1] === 'true' : row![3] === 'NULL' ? null : Number(row![3]);
        expect(stored, `${plan.key} ${key}`).toEqual(value);
      }
      for (const price of plan.prices) {
        expect(seed).toMatch(
          new RegExp(
            `\\('${plan.key}', '${price.currency}', ${price.amountMinor}(::bigint)?, '${price.interval}'\\)`,
          ),
        );
      }
    }
  });

  it('plan names and prices map safely', () => {
    expect(planNames({ en: 'Pro', fa: 'حرفه‌ای' })).toEqual({ en: 'Pro', fa: 'حرفه‌ای' });
    expect(planNames(null)).toEqual({ en: '', fa: '' });
    expect(toPriceView({ currency: 'IRR', amountMinor: 30_000_000n, interval: 'year' })).toEqual({
      currency: 'IRR',
      amountMinor: 30_000_000,
      interval: 'year',
    });
  });
});
