import type { GoalStatus } from '@habit/shared-types';

/**
 * Status rules of goals (P4-01, ADR-0039), pure. Every status may follow every other — the user
 * decides where a goal stands (reopening a completed or abandoned goal is allowed). Only
 * `completedAt` follows the status: set when the goal becomes `completed`, kept while it stays
 * completed, cleared when it leaves `completed`.
 */
export function applyStatus(
  current: { status: GoalStatus; completedAt: Date | null },
  next: GoalStatus,
  now: Date,
): { status: GoalStatus; completedAt: Date | null } {
  if (next === current.status) return current;
  return { status: next, completedAt: next === 'completed' ? now : null };
}
