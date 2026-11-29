import type { Goal } from '@habit/shared-types';
import type { Goal as GoalRow } from '../../generated/prisma/client.js';
import { fromDbDate } from '../habits/index.js';

/** A `goals` row → the API contract (P4-01, ADR-0039). Dates via the habits module's helpers. */
export function toGoal(row: GoalRow): Goal {
  return {
    id: row.id,
    categoryId: row.categoryId,
    type: row.type,
    customType: row.customType,
    title: row.title,
    description: row.description,
    successCriteria: row.successCriteria,
    targetValue: row.targetValue === null ? null : row.targetValue.toNumber(),
    targetUnit: row.targetUnit,
    startDate: fromDbDate(row.startDate),
    targetDate: row.targetDate === null ? null : fromDbDate(row.targetDate),
    priority: row.priority,
    status: row.status,
    visibility: row.visibility,
    completedAt: row.completedAt?.toISOString() ?? null,
    version: row.version,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
