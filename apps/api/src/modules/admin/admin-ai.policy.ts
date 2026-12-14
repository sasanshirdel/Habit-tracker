import type { AiRuntimeOverrides } from '../ai/index.js';
import type { AdminAuditPayload } from './admin-audit.js';
import type { AdminAiConfigInput, AdminAiCost, AdminAiCounts } from './admin-ai.schemas.js';

/**
 * Pure rules of the AI management console (backlog P10-09 part 1, ADR-0096): the usage window,
 * the aggregation of ledger groups into counts, the audit state of the runtime overrides and the
 * model choice check. No I/O, unit-tested in `admin-ai.policy.test.ts`.
 */

/** One group of the metadata-only ledger (`ai_usage_events`), as the aggregate query returns it. */
export interface AiLedgerGroup {
  readonly day: string;
  readonly provider: string;
  readonly model: string | null;
  readonly feature: string;
  readonly status: string;
  readonly errorCode: string | null;
  readonly currency: string;
  readonly count: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costMicros: number;
}

const DAY_MS = 86_400_000;

/** The last `days` whole UTC days, today included: `[from, toExclusive)` and inclusive labels. */
export function usageWindow(
  now: Date,
  days: number,
): { from: Date; toExclusive: Date; fromDay: string; toDay: string } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(today - (days - 1) * DAY_MS);
  const toExclusive = new Date(today + DAY_MS);
  return {
    from,
    toExclusive,
    fromDay: from.toISOString().slice(0, 10),
    toDay: new Date(today).toISOString().slice(0, 10),
  };
}

export function emptyCounts(): AdminAiCounts {
  return {
    requests: 0,
    succeeded: 0,
    failed: 0,
    blocked: 0,
    contentRefused: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cost: [],
  };
}

function addCost(cost: AdminAiCost[], currency: string, micros: number): void {
  if (micros === 0) return;
  const entry = cost.find((c) => c.currency === currency);
  if (entry) entry.micros += micros;
  else cost.push({ currency, micros });
  cost.sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Adds one ledger group to running counts (mutates `counts`). Currencies are never summed. */
export function addGroup(counts: AdminAiCounts, group: AiLedgerGroup): void {
  counts.requests += group.count;
  if (group.status === 'succeeded') counts.succeeded += group.count;
  if (group.status === 'failed') counts.failed += group.count;
  if (group.status.startsWith('blocked_')) counts.blocked += group.count;
  if (group.errorCode === 'AI_CONTENT_BLOCKED') counts.contentRefused += group.count;
  counts.inputTokens += group.inputTokens;
  counts.outputTokens += group.outputTokens;
  counts.totalTokens += group.totalTokens;
  addCost(counts.cost, group.currency, group.costMicros);
}

/** Groups → counts per key, sorted by key (`keyOf` must be stable). */
export function countsBy<K extends string>(
  groups: readonly AiLedgerGroup[],
  keyOf: (group: AiLedgerGroup) => K,
): Map<K, AdminAiCounts> {
  const out = new Map<K, AdminAiCounts>();
  for (const group of groups) {
    const key = keyOf(group);
    let counts = out.get(key);
    if (!counts) {
      counts = emptyCounts();
      out.set(key, counts);
    }
    addGroup(counts, group);
  }
  return new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/** Every UTC day of the window with its counts (days without rows → zeros), oldest first. */
export function dailyCounts(
  groups: readonly AiLedgerGroup[],
  fromDay: string,
  days: number,
): (AdminAiCounts & { day: string })[] {
  const byDay = countsBy(groups, (g) => g.day);
  const start = Date.parse(`${fromDay}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
    return { day, ...(byDay.get(day) ?? emptyCounts()) };
  });
}

/** Error codes of failed / refused calls with their counts, most frequent first. */
export function errorCounts(groups: readonly AiLedgerGroup[]): { code: string; count: number }[] {
  const out = new Map<string, number>();
  for (const g of groups) {
    if (g.errorCode) out.set(g.errorCode, (out.get(g.errorCode) ?? 0) + g.count);
  }
  return [...out.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/** The request body → the stored overrides. */
export function overridesFromInput(input: AdminAiConfigInput): AiRuntimeOverrides {
  return {
    providerEnabled: input.providerEnabled,
    model: input.model,
    dailyRequests: input.limits.dailyRequests,
    dailyTokens: input.limits.dailyTokens,
    monthlyRequests: input.limits.monthlyRequests,
    monthlyTokens: input.limits.monthlyTokens,
    ratePerMinute: input.ratePerMinute,
    budgetMonthlyMicros: input.budgetMonthlyMicros,
  };
}

/** Audit before / after of the overrides: flat scalars, `null` = environment value. */
export function overridesAudit(overrides: AiRuntimeOverrides): AdminAuditPayload {
  return {
    providerEnabled: overrides.providerEnabled,
    model: overrides.model,
    dailyRequests: overrides.dailyRequests,
    dailyTokens: overrides.dailyTokens,
    monthlyRequests: overrides.monthlyRequests,
    monthlyTokens: overrides.monthlyTokens,
    ratePerMinute: overrides.ratePerMinute,
    budgetMonthlyMicros: overrides.budgetMonthlyMicros,
  };
}

export function sameOverrides(a: AiRuntimeOverrides, b: AiRuntimeOverrides): boolean {
  return (Object.keys(a) as (keyof AiRuntimeOverrides)[]).every((k) => a[k] === b[k]);
}

/**
 * Why a model override is refused, or null: a model can be chosen only among the server-configured
 * options, and not at all while the environment configures no provider (`none`).
 */
export function modelRefusal(
  model: string | null,
  options: readonly string[],
): 'model_not_configured' | null {
  if (model === null) return null;
  return options.includes(model) ? null : 'model_not_configured';
}
