import type { EntitlementKey, PlanCurrency, PlanPriceInterval } from '@habit/shared-types';

/**
 * The interim plan catalog (backlog P9-01, ADR-0074) as seeded by the migration
 * `20261226090000_plans_entitlements` (between `seed:begin` and `seed:end`). The values are
 * **placeholders** until the owner decides limits and prices (ROADMAP decision #64); every price
 * is a hidden placeholder. `billing.int.test.ts` keeps this constant and the seeded rows equal.
 * Change the catalog with a new plan version (`PlanCatalogService`), never by editing this file
 * alone.
 */
export const PLAN_CATALOG_SEED: ReadonlyArray<{
  key: string;
  names: { en: string; fa: string };
  sortOrder: number;
  entitlements: Readonly<Record<EntitlementKey, boolean | number | null>>;
  prices: ReadonlyArray<{
    currency: PlanCurrency;
    amountMinor: number;
    interval: PlanPriceInterval;
  }>;
}> = [
  {
    key: 'free',
    names: { en: 'Free', fa: 'رایگان' },
    sortOrder: 0,
    entitlements: {
      'habits.active.max': 10,
      'goals.active.max': 3,
      'ai.coach': true,
      'ai.monthly_requests': 1000,
      'ai.monthly_tokens': 1_000_000,
      'analytics.advanced': false,
      'journal.advanced': false,
      'planning.advanced': false,
      integrations: false,
      'export.advanced': false,
      accountability: false,
    },
    prices: [],
  },
  {
    key: 'pro',
    names: { en: 'Pro', fa: 'حرفه‌ای' },
    sortOrder: 1,
    entitlements: {
      'habits.active.max': null,
      'goals.active.max': null,
      'ai.coach': true,
      'ai.monthly_requests': 5000,
      'ai.monthly_tokens': 5_000_000,
      'analytics.advanced': true,
      'journal.advanced': true,
      'planning.advanced': true,
      integrations: true,
      'export.advanced': true,
      accountability: true,
    },
    prices: [
      { currency: 'USD', amountMinor: 499, interval: 'month' },
      { currency: 'USD', amountMinor: 3999, interval: 'year' },
      { currency: 'IRR', amountMinor: 3_000_000, interval: 'month' },
      { currency: 'IRR', amountMinor: 30_000_000, interval: 'year' },
    ],
  },
];
