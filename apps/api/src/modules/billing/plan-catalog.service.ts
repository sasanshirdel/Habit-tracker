import { Injectable } from '@nestjs/common';
import {
  ENTITLEMENT_DEFINITIONS,
  type CatalogPlan,
  type EntitlementKey,
  type PlanCatalog,
  type PlanCurrency,
  type PlanNames,
  type PlanPriceInterval,
  type PlanPriceView,
} from '@habit/shared-types';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { resolveEntitlements } from './entitlements.js';

/** A catalog write that breaks the versioning rules (no HTTP surface yet, ADR-0074). */
export class PlanCatalogError extends Error {
  constructor(
    readonly reason:
      | 'plan_not_found'
      | 'version_not_found'
      | 'version_not_draft'
      | 'unknown_entitlement'
      | 'invalid_entitlement_value'
      | 'invalid_price',
    message: string,
  ) {
    super(message);
    this.name = 'PlanCatalogError';
  }
}

export interface DraftVersionInput {
  notes?: string;
  entitlements: Partial<Record<EntitlementKey, boolean | number | null>>;
  prices?: ReadonlyArray<{
    currency: PlanCurrency;
    amountMinor: number;
    interval: PlanPriceInterval;
    active?: boolean;
    placeholder?: boolean;
  }>;
}

export function planNames(value: unknown): PlanNames {
  const names = (value ?? {}) as Partial<PlanNames>;
  return { en: String(names.en ?? ''), fa: String(names.fa ?? '') };
}

export function toPriceView(row: {
  currency: string;
  amountMinor: bigint | number;
  interval: string;
}): PlanPriceView {
  return {
    currency: row.currency as PlanCurrency,
    amountMinor: Number(row.amountMinor),
    interval: row.interval as PlanPriceInterval,
  };
}

/**
 * The plan catalog (backlog P9-01, ADR-0074). Reads the active plans with their published
 * version; writes go through versions only: `createDraftVersion` copies nothing implicitly and
 * `publishVersion` retires the previous published version in the same transaction, so users
 * assigned to it keep it (database triggers make published versions immutable).
 *
 * HTTP writes are admin-only (`plans.write`, step-up, audited — P10-08 part 2, ADR-0095): the
 * admin billing API creates drafts, discards them and publishes them through these methods.
 */
@Injectable()
export class PlanCatalogService {
  constructor(private readonly prisma: PrismaService) {}

  /** `GET /plans`: active plans that have a published version, offered prices only. */
  async catalog(): Promise<PlanCatalog> {
    const plans = await this.prisma.plan.findMany({
      where: { active: true, versions: { some: { status: 'published' } } },
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
      include: {
        versions: {
          where: { status: 'published' },
          include: {
            entitlements: true,
            prices: {
              where: { active: true, placeholder: false },
              orderBy: [{ currency: 'asc' }, { interval: 'asc' }],
            },
          },
        },
      },
    });
    return {
      plans: plans.flatMap((plan): CatalogPlan[] => {
        const version = plan.versions[0];
        if (!version) return [];
        return [
          {
            key: plan.key,
            names: planNames(plan.names),
            version: version.version,
            entitlements: resolveEntitlements(version.entitlements),
            prices: version.prices.map(toPriceView),
          },
        ];
      }),
    };
  }

  /** A new draft version (next number) of `planKey` with exactly these entitlements and prices. */
  async createDraftVersion(
    planKey: string,
    input: DraftVersionInput,
    db: DatabaseTransaction | PrismaService = this.prisma,
  ): Promise<{ id: string; version: number }> {
    const entitlements = Object.entries(input.entitlements).map(([key, value]) => {
      if (!Object.hasOwn(ENTITLEMENT_DEFINITIONS, key)) {
        throw new PlanCatalogError('unknown_entitlement', `Unknown entitlement ${key}.`);
      }
      const kind = ENTITLEMENT_DEFINITIONS[key as EntitlementKey];
      if (kind === 'boolean') {
        if (typeof value !== 'boolean') {
          throw new PlanCatalogError('invalid_entitlement_value', `${key} needs true or false.`);
        }
        return { key, kind, boolValue: value, limitValue: null };
      }
      if (
        value !== null &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      ) {
        throw new PlanCatalogError(
          'invalid_entitlement_value',
          `${key} needs a count ≥ 0 or null.`,
        );
      }
      return { key, kind, boolValue: null, limitValue: value === null ? null : BigInt(value) };
    });
    for (const price of input.prices ?? []) {
      if (!Number.isSafeInteger(price.amountMinor) || price.amountMinor < 0) {
        throw new PlanCatalogError(
          'invalid_price',
          'A price is an integer number of minor units ≥ 0.',
        );
      }
    }
    const plan = await db.plan.findUnique({ where: { key: planKey }, select: { id: true } });
    if (!plan) throw new PlanCatalogError('plan_not_found', `No plan ${planKey}.`);
    const last = await db.planVersion.findFirst({
      where: { planId: plan.id },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const created = await db.planVersion.create({
      data: {
        planId: plan.id,
        version: (last?.version ?? 0) + 1,
        notes: input.notes ?? null,
        entitlements: { create: entitlements },
        prices: {
          create: (input.prices ?? []).map((p) => ({
            currency: p.currency,
            amountMinor: BigInt(p.amountMinor),
            interval: p.interval,
            active: p.active ?? false,
            placeholder: p.placeholder ?? !(p.active ?? false),
          })),
        },
      },
      select: { id: true, version: true },
    });
    return created;
  }

  /**
   * Publishes a draft: the plan's published version (if any) is retired at `now` in the same
   * transaction. Users assigned to the retired version keep it; users on the default plan with no
   * assignment follow the new published `free` version (ADR-0074).
   */
  async publishVersion(versionId: string, now: Date = new Date()): Promise<void> {
    await this.prisma.$transaction((tx) => this.publishVersionIn(tx, versionId, now));
  }

  /**
   * `publishVersion` inside the caller's transaction (the admin API audits in the same one,
   * ADR-0095). Returns the id of the version it retired, if any.
   */
  async publishVersionIn(
    tx: DatabaseTransaction,
    versionId: string,
    now: Date = new Date(),
  ): Promise<{ retiredVersionId: string | null }> {
    const version = await tx.planVersion.findUnique({ where: { id: versionId } });
    if (!version) throw new PlanCatalogError('version_not_found', 'No such plan version.');
    if (version.status !== 'draft') {
      throw new PlanCatalogError('version_not_draft', 'Only a draft can be published.');
    }
    const previous = await tx.planVersion.findFirst({
      where: { planId: version.planId, status: 'published' },
      select: { id: true },
    });
    await tx.planVersion.updateMany({
      where: { planId: version.planId, status: 'published' },
      data: { status: 'retired', retiredAt: now },
    });
    await tx.planVersion.update({
      where: { id: versionId },
      data: { status: 'published', publishedAt: now },
    });
    return { retiredVersionId: previous?.id ?? null };
  }
}
