import type { Goal, GoalPriority, GoalStatus, GoalType } from '@habit/shared-types';
import {
  goalCreateSchema,
  type GoalCreateInput,
  type GoalCreateRequest,
  type GoalUpdateInput,
} from '@habit/shared-validation';
import type { FieldErrors, Resolver } from 'react-hook-form';
import { parseAmount } from '@/lib/habits/format';

/**
 * The create/edit goal form (backlog P4-01, ADR-0039): flat text fields as the inputs hold them,
 * turned into a `POST /goals` body and checked with the shared `goalCreateSchema` — the rules the
 * API applies (ADR-0020: shared schemas, immediate feedback only).
 */
export interface GoalFormValues {
  title: string;
  description: string;
  type: GoalType;
  customType: string;
  successCriteria: string;
  /** Typed amount (Persian digits accepted); blank = none. */
  targetValue: string;
  targetUnit: string;
  startDate: string;
  targetDate: string;
  priority: GoalPriority;
  status: GoalStatus;
  /** `''` = uncategorised. */
  categoryId: string;
}

/** Form fields in visual order (the first invalid one gets focus). */
export const GOAL_FORM_FIELDS = [
  'title',
  'type',
  'customType',
  'description',
  'successCriteria',
  'targetValue',
  'targetUnit',
  'startDate',
  'targetDate',
  'priority',
  'status',
  'categoryId',
] as const satisfies readonly (keyof GoalFormValues)[];
export type GoalFormField = (typeof GOAL_FORM_FIELDS)[number];

export function defaultGoalFormValues(today: string): GoalFormValues {
  return {
    title: '',
    description: '',
    type: 'personal',
    customType: '',
    successCriteria: '',
    targetValue: '',
    targetUnit: '',
    startDate: today,
    targetDate: '',
    priority: 'medium',
    status: 'not_started',
    categoryId: '',
  };
}

export function goalFormValuesOf(goal: Goal): GoalFormValues {
  return {
    title: goal.title,
    description: goal.description ?? '',
    type: goal.type,
    customType: goal.customType ?? '',
    successCriteria: goal.successCriteria ?? '',
    targetValue: goal.targetValue === null ? '' : String(goal.targetValue),
    targetUnit: goal.targetUnit ?? '',
    startDate: goal.startDate,
    targetDate: goal.targetDate ?? '',
    priority: goal.priority,
    status: goal.status,
    categoryId: goal.categoryId ?? '',
  };
}

/** The request body the form's values stand for (unreadable amounts are left to the resolver). */
export function goalRequestOf(values: GoalFormValues): GoalCreateInput {
  const amount = values.targetValue.trim();
  return {
    title: values.title,
    description: values.description,
    type: values.type,
    customType: values.type === 'custom' ? values.customType.trim() || null : null,
    successCriteria: values.successCriteria,
    targetValue: amount === '' ? null : (parseAmount(amount) ?? Number.NaN),
    targetUnit: amount === '' ? null : values.targetUnit.trim() || null,
    startDate: values.startDate,
    targetDate: values.targetDate || null,
    priority: values.priority,
    status: values.status,
    categoryId: values.categoryId || null,
  };
}

/** The fields of `next` that differ from `goal` (what an edit sends). */
export function goalChanges(goal: Goal, next: GoalCreateRequest): GoalUpdateInput {
  const changes: GoalUpdateInput = {};
  const set = <K extends keyof GoalUpdateInput>(key: K, value: GoalUpdateInput[K]) => {
    changes[key] = value;
  };
  if (next.title !== goal.title) set('title', next.title);
  if (next.description !== goal.description) set('description', next.description);
  if (next.type !== goal.type) set('type', next.type);
  if (next.customType !== goal.customType) set('customType', next.customType);
  if (next.successCriteria !== goal.successCriteria) set('successCriteria', next.successCriteria);
  if (next.targetValue !== goal.targetValue) set('targetValue', next.targetValue);
  if (next.targetUnit !== goal.targetUnit) set('targetUnit', next.targetUnit);
  if (next.startDate !== undefined && next.startDate !== goal.startDate) {
    set('startDate', next.startDate);
  }
  if (next.targetDate !== goal.targetDate) set('targetDate', next.targetDate);
  if (next.priority !== goal.priority) set('priority', next.priority);
  if (next.status !== goal.status) set('status', next.status);
  if (next.categoryId !== goal.categoryId) set('categoryId', next.categoryId);
  return changes;
}

function fieldOfPath(path: readonly PropertyKey[]): GoalFormField | null {
  const head = String(path[0]);
  return (GOAL_FORM_FIELDS as readonly string[]).includes(head) ? (head as GoalFormField) : null;
}

/** React Hook Form resolver: builds the body and runs `goalCreateSchema` on it. */
export const goalFormResolver: Resolver<GoalFormValues, unknown, GoalCreateRequest> = (values) => {
  const errors: Record<string, { type: string; message: string }> = {};
  if (values.targetValue.trim() !== '' && parseAmount(values.targetValue) === null) {
    errors.targetValue = { type: 'invalid_format', message: 'invalid_format' };
  }
  const result = goalCreateSchema.safeParse(goalRequestOf(values));
  if (result.success && Object.keys(errors).length === 0) {
    return { values: result.data, errors: {} };
  }
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = fieldOfPath(issue.path);
      if (field && !(field in errors)) errors[field] = { type: issue.code, message: issue.code };
    }
  }
  if (Object.keys(errors).length === 0) errors.root = { type: 'custom', message: 'custom' };
  return { values: {}, errors: errors as FieldErrors<GoalFormValues> };
};

/** Whole days from `today` to `date` (negative when past). Both local ISO dates. */
export function daysUntil(today: string, date: string): number {
  const at = (d: string) => Date.parse(`${d}T00:00:00Z`);
  return Math.round((at(date) - at(today)) / 86_400_000);
}
