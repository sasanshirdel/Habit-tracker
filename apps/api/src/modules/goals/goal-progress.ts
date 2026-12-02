// Goal progress (backlog P4-02, ADR-0041) is pure, so it lives in `@habit/habit-engine` since
// P6-01 (ADR-0055), where the metrics registry reuses it; the goals module keeps this entry.
export {
  amountFraction,
  countingEntries,
  currentAmount,
  milestoneAmountReached,
  progressSeries,
  replacedEntryIds,
  summarizeProgress,
  wholePercent,
  type GoalTargetFact,
  type MilestoneFact,
  type ProgressEntryFact,
} from '@habit/habit-engine';
