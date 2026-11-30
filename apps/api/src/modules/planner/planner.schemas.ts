import { z } from 'zod';
import {
  PLANNER_BLOCK_KINDS,
  PLANNER_CONFLICT_TYPES,
  PLANNER_LIMITS,
  PLANNER_SUGGESTION_DURATION_SOURCES,
  PLANNER_SUGGESTION_PROBLEMS,
  PLANNER_SUGGESTION_REASONS,
  PLANNER_SUGGESTION_UNFIT_REASONS,
  TASK_STATUSES,
} from '@habit/shared-types';
import {
  plannerAvailabilityUpdateSchema,
  plannerBlockCreateSchema,
  plannerBlockUpdateSchema,
  plannerExpectedVersionQuerySchema,
  plannerRangeQuerySchema,
  plannerSuggestionsApplySchema,
  plannerSuggestionsQuerySchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the planner routes (backlog P4-07, ADR-0045). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `planner.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });
const minuteOfDay = (description: string) => z.int().min(0).max(1440).meta({ description });

export const blockIdParamSchema = z.uuid().meta({ description: 'Id of one of your blocks.' });
export const plannerRangeParamsSchema = plannerRangeQuerySchema;
export const plannerExpectedVersionParamsSchema = plannerExpectedVersionQuerySchema;

export const plannerBlockCreateBodySchema = plannerBlockCreateSchema.meta({
  description:
    'A new block on a local date (your profile time zone), `startMinute`..`endMinute` in minutes ' +
    'since local midnight; it ends by midnight (`endMinute` ≤ 1440). `kind` `task` (default) ' +
    'needs `taskId` (one of your tasks, not deleted (404) or archived (409 `TASK_ARCHIVED`)); its ' +
    '`title` defaults to the task’s. Other kinds need a `title` and link no task. Buffers: ' +
    `0..${PLANNER_LIMITS.bufferMaxMinutes} minutes before and after. At most ` +
    `${PLANNER_LIMITS.blocksPerDayMax} blocks per date. Conflicts never refuse a block: read them ` +
    'from `GET /planner`.',
});

export const plannerBlockUpdateBodySchema = plannerBlockUpdateSchema.meta({
  description:
    'Any non-empty subset: a move (`date`, `startMinute`, `endMinute`), a resize, or an edit. ' +
    'A `kind` other than `task` unlinks the task. The rules are checked on the block after the ' +
    'edit. `expectedVersion` (optional): the `version` you last saw (409 `VERSION_CONFLICT` if it ' +
    'changed — unless the edit changes nothing).',
});

export const plannerAvailabilityBodySchema = plannerAvailabilityUpdateSchema.meta({
  description:
    'All seven ISO weekdays (1 = Monday), each with `startMinute` and `endMinute` (minutes since ' +
    'local midnight, end after start) or both `null` (not available). Replaces your hours.',
});

export const plannerTaskRefSchema = component(
  z.strictObject({
    id: z.uuid(),
    title: z.string(),
    status: z.enum(TASK_STATUSES),
    dueDate: localDate('Its due date; `null` = none.').nullable(),
    estimatedMinutes: z.int().min(1).nullable(),
    state: z.enum(['active', 'archived', 'deleted']).meta({
      description: '`deleted` = deleted and still restorable; a purged task unlinks the block.',
    }),
  }),
  { id: 'PlannerTaskRef', description: 'The task a block works on.' },
);

export const plannerBlockSchema = component(
  z.strictObject({
    id: z.uuid(),
    date: localDate('Local date in your profile time zone.'),
    startMinute: minuteOfDay('Minutes since local midnight (0..1439).'),
    endMinute: minuteOfDay('Minutes since local midnight, after `startMinute` (≤ 1440).'),
    kind: z.enum(PLANNER_BLOCK_KINDS),
    title: z.string(),
    notes: z.string().nullable(),
    bufferBeforeMinutes: z.int().min(0).max(PLANNER_LIMITS.bufferMaxMinutes),
    bufferAfterMinutes: z.int().min(0).max(PLANNER_LIMITS.bufferMaxMinutes),
    taskId: z.uuid().nullable().meta({ description: 'Task blocks only; `null` once purged.' }),
    task: plannerTaskRefSchema.nullable(),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to write conditionally.' }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'PlannerBlock', description: 'One of your time blocks.' },
);

export const plannerAvailabilitySchema = component(
  z.strictObject({
    days: z
      .array(
        z.strictObject({
          weekday: z.int().min(1).max(7),
          startMinute: minuteOfDay('Start; `null` = not available.').nullable(),
          endMinute: minuteOfDay('End; `null` = not available.').nullable(),
        }),
      )
      .length(7),
    isDefault: z.boolean().meta({ description: 'You have not saved hours: 09:00–17:00 daily.' }),
  }),
  { id: 'PlannerAvailability', description: 'Your available hours per weekday, Monday first.' },
);

export const plannerViewSchema = component(
  z.strictObject({
    from: localDate('First day.'),
    to: localDate('Last day.'),
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    days: z.array(
      z.strictObject({
        date: localDate('The day.'),
        weekday: z.int().min(1).max(7),
        startMinute: z.int().min(0).max(1440).nullable(),
        endMinute: z.int().min(0).max(1440).nullable(),
        availableMinutes: z.int().min(0),
        plannedMinutes: z.int().min(0),
        freeMinutes: z.int().min(0),
        overCapacity: z.boolean(),
      }),
    ),
    blocks: z.array(plannerBlockSchema),
    conflicts: z.array(
      z.strictObject({
        type: z.enum(PLANNER_CONFLICT_TYPES),
        date: localDate('The day.'),
        blockIds: z.array(z.uuid()),
      }),
    ),
    availability: plannerAvailabilitySchema,
  }),
  {
    id: 'PlannerView',
    description:
      'The days asked for with available, planned (durations plus buffers) and free minutes, their blocks, and the conflicts: `overlap`, `buffer_overlap`, `outside_availability`, `over_capacity` (a day; no blocks), `past_due` (an open task planned after its due date).',
  },
);

export const plannerNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'PlannerNotFoundError',
    description:
      '404 `NOT_FOUND`: the block (or the `taskId` given) is not one of yours — missing, deleted or someone else’s look the same.',
  },
);

export const plannerConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'TASK_ARCHIVED', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.enum(['block_limit']).optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'PlannerConflictError',
    description:
      '409: `VERSION_CONFLICT` (the block is no longer `expectedVersion`; `details.currentVersion`), `TASK_ARCHIVED` (restore the task before planning it), `CONFLICT` with `details.reason` `block_limit` (the date has the most blocks, `details.limit`).',
  },
);

export const plannerSuggestionsParamsSchema = plannerSuggestionsQuerySchema;

export const plannerSuggestionsApplyBodySchema = plannerSuggestionsApplySchema.meta({
  description:
    'The suggested blocks you confirmed for `date` — all, some, or with edited times: each a task ' +
    'of yours at most once, `startMinute`/`endMinute` on the 15-minute grid (minutes since local ' +
    'midnight, ending by midnight), buffers 0..240. Re-checked against your current plan; all are ' +
    'created or none.',
});

const suggestionReasons = z.array(z.enum(PLANNER_SUGGESTION_REASONS)).meta({
  description:
    'Why the task ranks where it does, most important first: `overdue`, `due_today`, `do_first` (urgent and important), `due_soon` (within 3 days), `important`, `high_priority` (high or critical), `in_progress`.',
});

export const plannerSuggestionsSchema = component(
  z.strictObject({
    date: localDate('The day proposed for.'),
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    startMinute: z.int().min(0).max(1440).nullable(),
    endMinute: z.int().min(0).max(1440).nullable(),
    earliestStartMinute: z.int().min(0).max(1440).nullable().meta({
      description: 'Nothing is proposed before this minute (now, rounded up, on today).',
    }),
    historyFactor: z.number().min(0.5).max(2).nullable().meta({
      description:
        'Actual ÷ estimated minutes of your recent completed tasks, applied to estimates; `null` = fewer than 3 such tasks.',
    }),
    blocks: z.array(
      z.strictObject({
        taskId: z.uuid(),
        title: z.string(),
        startMinute: z.int().min(0).max(1439),
        endMinute: z.int().min(1).max(1440),
        bufferBeforeMinutes: z.int().min(0).max(PLANNER_LIMITS.bufferMaxMinutes),
        bufferAfterMinutes: z.int().min(0).max(PLANNER_LIMITS.bufferMaxMinutes),
        durationMinutes: z.int().min(15),
        durationSource: z.enum(PLANNER_SUGGESTION_DURATION_SOURCES),
        reasons: suggestionReasons,
      }),
    ),
    unfit: z.array(
      z.strictObject({
        taskId: z.uuid(),
        title: z.string(),
        durationMinutes: z.int().min(15),
        reason: z.enum(PLANNER_SUGGESTION_UNFIT_REASONS),
        reasons: suggestionReasons,
      }),
    ),
    totals: z.strictObject({
      availableMinutes: z.int().min(0),
      existingPlannedMinutes: z.int().min(0),
      suggestedMinutes: z.int().min(0),
      freeMinutesAfter: z.int().min(0),
      consideredTasks: z.int().min(0),
      alreadyPlannedTasks: z.int().min(0),
    }),
  }),
  {
    id: 'PlannerSuggestions',
    description:
      'A proposed schedule for one day (deterministic heuristic; nothing was saved): your open top-level tasks placed in free available time, existing blocks untouched, never overbooked. `unfit` lists ranked tasks that did not fit with a `reason` (`day_unavailable`, `day_past`, `block_limit`, `too_long`, `no_room`).',
  },
);

export const plannerSuggestionsAppliedSchema = component(
  z.strictObject({ date: localDate('The day.'), blocks: z.array(plannerBlockSchema) }),
  { id: 'PlannerSuggestionsApplied', description: 'The blocks created from your confirmation.' },
);

export const plannerSuggestionConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['SUGGESTION_CONFLICT', 'TASK_ARCHIVED']),
    z
      .strictObject({
        problems: z.array(
          z.strictObject({
            kind: z.enum(PLANNER_SUGGESTION_PROBLEMS),
            index: z.int().min(0).optional(),
          }),
        ),
      })
      .optional(),
  ),
  {
    id: 'PlannerSuggestionConflictError',
    description:
      '409: `SUGGESTION_CONFLICT` — the confirmed blocks no longer fit your current plan; `details.problems` lists each (`index` = position in `blocks`): `past`, `outside_availability`, `overlap` (with a block, a buffer or another listed block), `already_planned`, `task_not_open`, `over_capacity`, `block_limit`. Nothing was created. `TASK_ARCHIVED`: restore the task first.',
  },
);
