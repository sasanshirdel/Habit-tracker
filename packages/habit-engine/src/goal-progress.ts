import type {
  GoalProgressEntryKind,
  GoalProgressMeasure,
  GoalProgressPoint,
  GoalProgressSummary,
} from '@habit/shared-types';

/**
 * Progress of a goal (backlog P4-02, ADR-0041), pure and deterministic. Moved here from the API
 * goals module in P6-01 (ADR-0055) so the metrics registry can reuse it as of a past date. The history is
 * append-only: a `correction` replaces an earlier entry with its own amount, a `void` cancels one.
 * An entry counts when nothing replaced it and it is not a void. Amounts are summed in integer
 * thousandths (the database keeps three decimals), so 0.1 + 0.2 is exactly 0.3.
 */

/** The facts of one stored entry the calculation needs. */
export interface ProgressEntryFact {
  id: string;
  kind: GoalProgressEntryKind;
  /** `null` exactly for a void. */
  amount: number | null;
  /** Local ISO date. */
  date: string;
  replacesId: string | null;
}

/** The facts of one milestone the calculation needs. */
export interface MilestoneFact {
  done: boolean;
}

export interface GoalTargetFact {
  targetValue: number | null;
  targetUnit: string | null;
}

const toThousandths = (value: number): bigint => BigInt(Math.round(value * 1000));
const fromThousandths = (value: bigint): number => Number(value) / 1000;

/** Ids of the entries that a later correction or void replaced. */
export function replacedEntryIds(entries: readonly ProgressEntryFact[]): Set<string> {
  const replaced = new Set<string>();
  for (const entry of entries) if (entry.replacesId !== null) replaced.add(entry.replacesId);
  return replaced;
}

/** The entries whose amount counts: not replaced, not a void. */
export function countingEntries<T extends ProgressEntryFact>(entries: readonly T[]): T[] {
  const replaced = replacedEntryIds(entries);
  return entries.filter(
    (entry) => entry.kind !== 'void' && entry.amount !== null && !replaced.has(entry.id),
  );
}

/** Sum of the counting entries. */
export function currentAmount(entries: readonly ProgressEntryFact[]): number {
  let sum = 0n;
  for (const entry of countingEntries(entries)) sum += toThousandths(entry.amount!);
  return fromThousandths(sum);
}

/** Cumulative totals at the end of each date that has counting entries, oldest first. */
export function progressSeries(entries: readonly ProgressEntryFact[]): GoalProgressPoint[] {
  const byDate = new Map<string, bigint>();
  for (const entry of countingEntries(entries)) {
    byDate.set(entry.date, (byDate.get(entry.date) ?? 0n) + toThousandths(entry.amount!));
  }
  let running = 0n;
  return [...byDate.keys()].sort().map((date) => {
    running += byDate.get(date)!;
    return { date, total: fromThousandths(running) };
  });
}

/**
 * Share reached, 0..1: `current / target`, clamped (a setback below zero is 0, overshooting is
 * 1). A target of zero is reached by any total of zero or more.
 */
export function amountFraction(current: number, target: number): number {
  if (target <= 0) return current >= 0 ? 1 : 0;
  const fraction = Number(toThousandths(current)) / Number(toThousandths(target));
  return Math.min(1, Math.max(0, fraction));
}

/** Whole percent, rounded down, so only a reached goal shows 100. */
export function wholePercent(fraction: number): number {
  return Math.floor(Math.round(fraction * 1e9) / 1e7);
}

/**
 * Where the goal stands. A goal with a target amount is measured by its entries (`amount`);
 * otherwise by the share of milestones done (`milestones`), or not at all (`none`).
 */
export function summarizeProgress(
  goal: GoalTargetFact,
  entries: readonly ProgressEntryFact[],
  milestones: readonly MilestoneFact[],
): GoalProgressSummary {
  const milestonesTotal = milestones.length;
  const milestonesDone = milestones.filter((m) => m.done).length;
  const counting = countingEntries(entries).length;
  let measure: GoalProgressMeasure;
  let current: number | null = null;
  let fraction: number | null = null;
  let reached = false;
  if (goal.targetValue !== null) {
    measure = 'amount';
    current = currentAmount(entries);
    fraction = amountFraction(current, goal.targetValue);
    reached = toThousandths(current) >= toThousandths(goal.targetValue);
  } else if (milestonesTotal > 0) {
    measure = 'milestones';
    fraction = milestonesDone / milestonesTotal;
    reached = milestonesDone === milestonesTotal;
  } else {
    measure = 'none';
  }
  return {
    measure,
    current,
    target: goal.targetValue,
    unit: goal.targetValue === null ? null : goal.targetUnit,
    fraction,
    percent: fraction === null ? null : wholePercent(fraction),
    reached,
    milestonesDone,
    milestonesTotal,
    countingEntries: counting,
  };
}

/** Whether a cumulative `current` amount has reached a milestone's `targetAmount`. */
export function milestoneAmountReached(
  current: number | null,
  targetAmount: number | null,
): boolean | null {
  if (targetAmount === null) return null;
  if (current === null) return false;
  return toThousandths(current) >= toThousandths(targetAmount);
}
