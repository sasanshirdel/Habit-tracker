import type { GoalRef } from '@habit/shared-types';
import type { DatabaseTransaction } from '../../database/index.js';
import type { Goal as GoalRow } from '../../generated/prisma/client.js';

/**
 * Links from habits and tasks to goals (backlog P4-03, ADR-0042). A habit or top-level task may
 * name one of its owner's goals in `goal_id`; the composite foreign key (goal_id, user_id) makes
 * another user's goal impossible to link, and erasing a goal clears only `goal_id`.
 *
 * This file sits in the habits module because the tasks module already depends on it and the
 * goals module depends on both: the check reads the `goals` table directly so habits never import
 * goals (no module cycle).
 */

/** Why a goal cannot be linked: missing, deleted or someone else's (`not_found`), or archived. */
export class GoalLinkError extends Error {
  override readonly name = 'GoalLinkError';
  constructor(readonly reason: 'not_found' | 'archived') {
    super(reason === 'archived' ? 'The goal is archived' : 'Goal not found');
  }
}

/**
 * Checks that `goalId` is one of the user's goals that can take a new link (not deleted, not
 * archived) and holds a share lock on it until the transaction ends, so a concurrent archive or
 * delete of the goal waits for this write. Another user's goal is indistinguishable from a missing
 * one.
 */
export async function assertLinkableGoal(
  tx: DatabaseTransaction,
  userId: string,
  goalId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<{ archived: boolean; deleted: boolean }[]>`
    SELECT archived_at IS NOT NULL AS archived, deleted_at IS NOT NULL AS deleted FROM goals
    WHERE id = ${goalId}::uuid AND user_id = ${userId}::uuid
    FOR SHARE`;
  const goal = rows[0];
  if (!goal || goal.deleted) throw new GoalLinkError('not_found');
  if (goal.archived) throw new GoalLinkError('archived');
}

/** The goal columns a habit or task read loads with its link. */
export const GOAL_REF_SELECT = {
  id: true,
  title: true,
  status: true,
  archivedAt: true,
  deletedAt: true,
} as const;

export type GoalRefRow = Pick<GoalRow, 'id' | 'title' | 'status' | 'archivedAt' | 'deletedAt'>;

/** The linked goal as habit and task reads carry it; `null` without a link. */
export function toGoalRef(row: GoalRefRow | null | undefined): GoalRef | null {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    state: row.deletedAt !== null ? 'deleted' : row.archivedAt !== null ? 'archived' : 'active',
  };
}
