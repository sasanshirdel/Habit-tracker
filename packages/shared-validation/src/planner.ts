import { z } from 'zod';
import { habitDateSchema, multiLineText, singleLineText } from './habits.js';

/**
 * Input rules of the planner (backlog P4-07, ADR-0045), shared by the API and the web forms. The
 * value lists repeat `@habit/shared-types` (a test in the API keeps them equal).
 */
export const PLANNER_BLOCK_KIND_VALUES = ['task', 'focus', 'break', 'event'] as const;
export const PLANNER_VALIDATION_LIMITS = {
  rangeMaxDays: 14,
  bufferMaxMinutes: 240,
  titleMaxLength: 200,
  notesMaxLength: 2000,
} as const;

const minuteOfDay = z.number().int().min(0).max(1440);
const buffer = z.number().int().min(0).max(PLANNER_VALIDATION_LIMITS.bufferMaxMinutes);
const expectedVersion = z.number().int().min(1);
export const plannerBlockKindSchema = z.enum(PLANNER_BLOCK_KIND_VALUES);
export const plannerTitleSchema = singleLineText(PLANNER_VALIDATION_LIMITS.titleMaxLength);
export const plannerNotesSchema = multiLineText(PLANNER_VALIDATION_LIMITS.notesMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);

const END_MESSAGE = 'Must be after startMinute (a block ends by midnight)';

interface BlockShape {
  kind?: (typeof PLANNER_BLOCK_KIND_VALUES)[number] | undefined;
  taskId?: string | null | undefined;
  title?: string | undefined;
  startMinute?: number | undefined;
  endMinute?: number | undefined;
}

/** Rules of a whole block (create, and the API re-checks the merged block of an edit). */
export function plannerBlockIssues(block: BlockShape): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  if (
    block.startMinute !== undefined &&
    block.endMinute !== undefined &&
    block.endMinute <= block.startMinute
  ) {
    issues.push({ path: ['endMinute'], message: END_MESSAGE });
  }
  if (block.startMinute !== undefined && block.startMinute > 1439) {
    issues.push({ path: ['startMinute'], message: 'Must be before midnight (0..1439)' });
  }
  if (block.kind !== undefined && block.kind !== 'task' && block.taskId) {
    issues.push({ path: ['taskId'], message: 'Only task blocks link a task' });
  }
  return issues;
}

/**
 * A new block. A `task` block needs `taskId` (its title defaults to the task's); any other kind
 * needs a `title` and links no task. Times are minutes since local midnight; the block ends by
 * midnight (`endMinute` ≤ 1440).
 */
export const plannerBlockCreateSchema = z
  .strictObject({
    date: habitDateSchema,
    startMinute: minuteOfDay,
    endMinute: minuteOfDay,
    kind: plannerBlockKindSchema.default('task'),
    taskId: z.uuid().nullable().optional(),
    title: plannerTitleSchema.optional(),
    notes: plannerNotesSchema.optional(),
    bufferBeforeMinutes: buffer.default(0),
    bufferAfterMinutes: buffer.default(0),
  })
  .superRefine((value, ctx) => {
    for (const issue of plannerBlockIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    if (value.kind === 'task' && !value.taskId) {
      ctx.addIssue({ code: 'custom', path: ['taskId'], message: 'A task block needs a task' });
    }
    if (value.kind !== 'task' && value.title === undefined) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'Required' });
    }
  });
export type PlannerBlockCreateInput = z.input<typeof plannerBlockCreateSchema>;
export type PlannerBlockCreateRequest = z.output<typeof plannerBlockCreateSchema>;

/**
 * An edit, a move (date / start / end) or a resize of a block: any non-empty subset. Changing the
 * kind away from `task` unlinks the task. `expectedVersion` (optional) refuses a stale edit with
 * `VERSION_CONFLICT`.
 */
export const plannerBlockUpdateSchema = z
  .strictObject({
    date: habitDateSchema.optional(),
    startMinute: minuteOfDay.optional(),
    endMinute: minuteOfDay.optional(),
    kind: plannerBlockKindSchema.optional(),
    taskId: z.uuid().nullable().optional(),
    title: plannerTitleSchema.optional(),
    notes: plannerNotesSchema.optional(),
    bufferBeforeMinutes: buffer.optional(),
    bufferAfterMinutes: buffer.optional(),
    expectedVersion: expectedVersion.optional(),
  })
  .refine(
    (value) =>
      Object.entries(value).some(([key, v]) => v !== undefined && key !== 'expectedVersion'),
    { message: 'Change at least one field' },
  )
  .superRefine((value, ctx) => {
    for (const issue of plannerBlockIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
export type PlannerBlockUpdateInput = z.input<typeof plannerBlockUpdateSchema>;
export type PlannerBlockUpdateRequest = z.output<typeof plannerBlockUpdateSchema>;

/** `GET /planner?from&to`: inclusive local dates, at most 14 days. */
export const plannerRangeQuerySchema = z
  .strictObject({ from: habitDateSchema, to: habitDateSchema })
  .superRefine((value, ctx) => {
    if (value.to < value.from) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'Must not be before from' });
      return;
    }
    const days =
      (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000 +
      1;
    if (days > PLANNER_VALIDATION_LIMITS.rangeMaxDays) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `At most ${PLANNER_VALIDATION_LIMITS.rangeMaxDays} days`,
      });
    }
  });
export type PlannerRangeQuery = z.output<typeof plannerRangeQuerySchema>;

/** `?expectedVersion=` of a block delete. */
export const plannerExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type PlannerExpectedVersionQuery = z.output<typeof plannerExpectedVersionQuerySchema>;

/** One weekday of `PUT /planner/availability`: both times, or both `null` (not available). */
export const plannerAvailabilityDaySchema = z
  .strictObject({
    weekday: z.number().int().min(1).max(7),
    startMinute: minuteOfDay.nullable(),
    endMinute: minuteOfDay.nullable(),
  })
  .superRefine((value, ctx) => {
    if ((value.startMinute === null) !== (value.endMinute === null)) {
      ctx.addIssue({ code: 'custom', path: ['endMinute'], message: 'Give both times or neither' });
    } else if (
      value.startMinute !== null &&
      value.endMinute !== null &&
      value.endMinute <= value.startMinute
    ) {
      ctx.addIssue({ code: 'custom', path: ['endMinute'], message: 'Must be after startMinute' });
    }
  });

/** `PUT /planner/availability`: all seven weekdays, each once. */
export const plannerAvailabilityUpdateSchema = z
  .strictObject({ days: z.array(plannerAvailabilityDaySchema).length(7) })
  .superRefine((value, ctx) => {
    const seen = new Set(value.days.map((d) => d.weekday));
    if (seen.size !== 7) {
      ctx.addIssue({ code: 'custom', path: ['days'], message: 'List each weekday once' });
    }
  });
export type PlannerAvailabilityUpdateRequest = z.output<typeof plannerAvailabilityUpdateSchema>;

/** `GET /planner/suggestions?date=` (P4-10, ADR-0048): the local date to propose a schedule for. */
export const plannerSuggestionsQuerySchema = z.strictObject({ date: habitDateSchema });
export type PlannerSuggestionsQuery = z.output<typeof plannerSuggestionsQuerySchema>;

const SUGGESTION_STEP = 15;
const onGrid = (value: number) => value % SUGGESTION_STEP === 0;

/**
 * `POST /planner/suggestions/apply`: the blocks the user confirmed (all, some, or with edited
 * times) for one date — each a task once, on the 15-minute grid, ending by midnight. The server
 * re-checks them against the current plan and creates all of them or none.
 */
export const plannerSuggestionsApplySchema = z
  .strictObject({
    date: habitDateSchema,
    blocks: z
      .array(
        z.strictObject({
          taskId: z.uuid(),
          startMinute: minuteOfDay,
          endMinute: minuteOfDay,
          bufferBeforeMinutes: buffer.default(0),
          bufferAfterMinutes: buffer.default(0),
        }),
      )
      .min(1)
      .max(50),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.blocks.forEach((block, index) => {
      for (const issue of plannerBlockIssues(block)) {
        ctx.addIssue({
          code: 'custom',
          path: ['blocks', index, ...issue.path],
          message: issue.message,
        });
      }
      for (const key of ['startMinute', 'endMinute'] as const) {
        if (!onGrid(block[key])) {
          ctx.addIssue({
            code: 'custom',
            path: ['blocks', index, key],
            message: `Must be a multiple of ${SUGGESTION_STEP} minutes`,
          });
        }
      }
      const id = block.taskId.toLowerCase();
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['blocks', index, 'taskId'],
          message: 'Listed twice',
        });
      }
      seen.add(id);
    });
  });
export type PlannerSuggestionsApplyInput = z.input<typeof plannerSuggestionsApplySchema>;
export type PlannerSuggestionsApplyRequest = z.output<typeof plannerSuggestionsApplySchema>;
