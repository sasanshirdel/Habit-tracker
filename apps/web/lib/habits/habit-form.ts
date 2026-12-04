import type { HabitType, HabitWeekRow } from '@habit/shared-types';
import {
  HABIT_COLOR_TOKENS,
  habitCreateSchema,
  unitAllowedFor,
  type HabitCreateInput,
  type HabitCreateRequest,
} from '@habit/shared-validation';
import type { FieldErrors, Resolver } from 'react-hook-form';
import { durationInputText, parseAmount, parseDuration } from './format';

/**
 * The create/edit habit form (backlog P3-07, ADR-0035): flat text fields as the inputs hold them,
 * turned into a `POST /habits` body and checked with the shared `habitCreateSchema` — the same
 * rules the API applies (ADR-0020: shared schemas, immediate feedback only).
 */

export type FormScheduleKind =
  'daily' | 'weekdays' | 'interval' | 'times_per_period' | 'monthly_days';

export interface HabitFormValues {
  name: string;
  /** Free text (P3-09: shown on the detail page); blank = none. */
  description: string;
  type: HabitType;
  unit: string;
  comparison: 'at_least' | 'at_most';
  /** Amount, lapses, or `h:mm` for durations. */
  targetValue: string;
  scheduleKind: FormScheduleKind;
  /** ISO weekdays as strings (checkbox values). */
  weekdays: string[];
  intervalDays: string;
  timesPerPeriod: string;
  period: 'week' | 'month';
  /** Kept as stored for monthly habits (the form offers no editor for them yet). */
  daysOfMonth: number[];
  /** Interval anchor of the current version (kept when the interval does not change). */
  anchorDate: string | null;
  startsOn: string;
  /** `''` = uncategorised. */
  categoryId: string;
  /** The goal it contributes to (P4-03); `''` = none. */
  goalId: string;
  color: string;
  icon: string;
  graceDays: string;
  /** Reminder times, local `HH:MM` (P8-07, ADR-0073); at most 3. */
  reminderTimes: string[];
}

/** Form fields in visual order (the first invalid one gets focus). */
export const HABIT_FORM_FIELDS = [
  'name',
  'description',
  'type',
  'targetValue',
  'unit',
  'scheduleKind',
  'weekdays',
  'intervalDays',
  'timesPerPeriod',
  'startsOn',
  'categoryId',
  'goalId',
  'graceDays',
  'reminderTimes',
] as const satisfies readonly (keyof HabitFormValues)[];
export type HabitFormField = (typeof HABIT_FORM_FIELDS)[number];

/** Where each form field's value sits in the request body (for API field errors). */
export const HABIT_FORM_BODY_PATHS: Partial<Record<HabitFormField, string>> = {
  targetValue: 'target',
  scheduleKind: 'schedule.kind',
  weekdays: 'schedule.daysOfWeek',
  intervalDays: 'schedule.intervalDays',
  timesPerPeriod: 'schedule.timesPerPeriod',
};

/** Which comparison each type's target uses (`null` = no target). */
export function comparisonFor(type: HabitType): 'at_least' | 'at_most' | 'either' | null {
  switch (type) {
    case 'binary':
    case 'frequency':
      return null;
    case 'negative':
      return 'at_most';
    case 'custom':
      return 'either';
    default:
      return 'at_least';
  }
}

export function defaultHabitFormValues(today: string): HabitFormValues {
  return {
    name: '',
    description: '',
    type: 'binary',
    unit: '',
    comparison: 'at_least',
    targetValue: '',
    scheduleKind: 'daily',
    weekdays: [],
    intervalDays: '2',
    timesPerPeriod: '3',
    period: 'week',
    daysOfMonth: [],
    anchorDate: null,
    startsOn: today,
    categoryId: '',
    goalId: '',
    color: 'teal',
    icon: 'check',
    graceDays: '0',
    reminderTimes: [],
  };
}

/** The form of an existing habit: its metadata and the rules of its current version. */
export function habitFormValuesOf(row: HabitWeekRow): HabitFormValues {
  const { habit } = row;
  const version =
    row.versions.find((v) => v.id === row.currentVersionId) ?? row.versions.at(-1) ?? null;
  const values = defaultHabitFormValues(habit.startsOn);
  values.name = habit.name;
  values.description = habit.description ?? '';
  values.type = habit.type;
  values.unit = habit.unit ?? '';
  values.categoryId = habit.categoryId ?? '';
  values.goalId = habit.goalId ?? '';
  values.color = habit.color ?? 'teal';
  values.icon = habit.icon ?? 'check';
  values.reminderTimes = [...habit.reminderTimes];
  if (!version) return values;
  values.graceDays = String(version.graceDays);
  if (version.target) {
    values.comparison = version.target.comparison;
    values.targetValue =
      habit.type === 'duration'
        ? durationInputText(version.target.value)
        : String(version.target.value);
  }
  const rule = version.schedule;
  values.scheduleKind = rule.kind;
  switch (rule.kind) {
    case 'weekdays':
      values.weekdays = rule.daysOfWeek.map(String);
      break;
    case 'interval':
      values.intervalDays = String(rule.intervalDays);
      values.anchorDate = rule.anchorDate;
      break;
    case 'times_per_period':
      values.timesPerPeriod = String(rule.timesPerPeriod);
      values.period = rule.period;
      break;
    case 'monthly_days':
      values.daysOfMonth = rule.daysOfMonth;
      break;
  }
  return values;
}

const int = (text: string): number => {
  const parsed = parseAmount(text);
  return parsed === null ? Number.NaN : parsed;
};

/** The request body the form describes (not yet validated). */
export function habitRequestOf(values: HabitFormValues): HabitCreateInput {
  const type = values.type;
  const kind = type === 'frequency' ? 'times_per_period' : values.scheduleKind;
  let schedule: HabitCreateInput['schedule'];
  switch (kind) {
    case 'weekdays':
      schedule = { kind, daysOfWeek: values.weekdays.map(Number) };
      break;
    case 'interval': {
      const intervalDays = int(values.intervalDays);
      schedule = values.anchorDate
        ? { kind, intervalDays, anchorDate: values.anchorDate }
        : { kind, intervalDays };
      break;
    }
    case 'times_per_period':
      schedule = { kind, period: values.period, timesPerPeriod: int(values.timesPerPeriod) };
      break;
    case 'monthly_days':
      schedule = { kind, daysOfMonth: values.daysOfMonth };
      break;
    default:
      schedule = { kind: 'daily' };
  }
  const comparison = comparisonFor(type);
  let target: HabitCreateInput['target'] = null;
  if (comparison !== null) {
    const raw = values.targetValue.trim();
    const value = raw === '' ? null : type === 'duration' ? parseDuration(raw) : parseAmount(raw);
    target =
      value === null
        ? null
        : { comparison: comparison === 'either' ? values.comparison : comparison, value };
  }
  const unitRule = unitAllowedFor(type);
  const unit = unitRule === 'none' ? null : values.unit.trim() || null;
  return {
    name: values.name,
    description: values.description,
    type,
    unit,
    schedule,
    target,
    graceDays: int(values.graceDays),
    categoryId: values.categoryId || null,
    goalId: values.goalId || null,
    icon: values.icon || null,
    color: (HABIT_COLOR_TOKENS as readonly string[]).includes(values.color)
      ? (values.color as HabitCreateInput['color'])
      : null,
    startsOn: values.startsOn,
    reminderTimes: values.reminderTimes,
  };
}

/** Form field of a schema issue path (`schedule.daysOfWeek` → `weekdays`). */
function fieldOfPath(path: readonly PropertyKey[]): HabitFormField | null {
  const [head, next] = path.map(String);
  switch (head) {
    case 'target':
      return 'targetValue';
    case 'schedule':
      if (next === 'daysOfWeek') return 'weekdays';
      if (next === 'intervalDays') return 'intervalDays';
      if (next === 'timesPerPeriod') return 'timesPerPeriod';
      return 'scheduleKind';
    case 'name':
    case 'description':
    case 'type':
    case 'unit':
    case 'startsOn':
    case 'categoryId':
    case 'goalId':
    case 'graceDays':
    case 'reminderTimes':
      return head;
    case 'endsOn':
      return 'startsOn';
    default:
      return null;
  }
}

/**
 * React Hook Form resolver: builds the body and runs `habitCreateSchema` on it. A target that is
 * typed but cannot be read (`abc`, `1:75`) is reported on its field before the schema runs.
 */
export const habitFormResolver: Resolver<HabitFormValues, unknown, HabitCreateRequest> = (
  values,
) => {
  const errors: Record<string, { type: string; message: string }> = {};
  const comparison = comparisonFor(values.type);
  if (comparison !== null && values.targetValue.trim() !== '') {
    const parsed =
      values.type === 'duration'
        ? parseDuration(values.targetValue)
        : parseAmount(values.targetValue);
    if (parsed === null) errors.targetValue = { type: 'invalid_format', message: 'invalid_format' };
  }
  const result = habitCreateSchema.safeParse(habitRequestOf(values));
  if (result.success && Object.keys(errors).length === 0) {
    return { values: result.data, errors: {} };
  }
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = fieldOfPath(issue.path);
      if (field && !(field in errors)) errors[field] = { type: issue.code, message: issue.code };
    }
  }
  // A rule no field shows (e.g. a colour outside the palette) still blocks the submit.
  if (Object.keys(errors).length === 0) errors.root = { type: 'custom', message: 'custom' };
  return { values: {}, errors: errors as FieldErrors<HabitFormValues> };
};
