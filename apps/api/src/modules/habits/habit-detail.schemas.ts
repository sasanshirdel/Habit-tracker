import { z } from 'zod';
import { HABIT_CHECK_IN_ACTIONS } from '@habit/shared-types';
import {
  HABIT_LIMITS,
  HABIT_NOTES_MAX_PER_HABIT,
  habitActivityQuerySchema,
  habitNoteCreateSchema,
  habitNoteListQuerySchema,
  habitNoteUpdateSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, paginatedSchema } from '../../openapi/index.js';

/**
 * Schemas of the habit detail routes (backlog P3-09, ADR-0037): private notes and the activity
 * log. Request rules come from `@habit/shared-validation`; response schemas mirror
 * `@habit/shared-types` (asserted in `habit-detail.test.ts`).
 */

export const noteIdParamSchema = z.uuid().meta({ description: 'Id of one of the habit’s notes.' });

export const noteCreateBodySchema = habitNoteCreateSchema.meta({
  description:
    `\`body\`: 1..${HABIT_LIMITS.noteMaxLength} characters (line breaks kept, trimmed; control ` +
    'and bidi-override characters refused). `localDate` (optional): the day the note is about, ' +
    'not after your today; `null` or absent = about the habit as a whole.',
});

export const noteUpdateBodySchema = habitNoteUpdateSchema.meta({
  description:
    'New `body` and/or `localDate` (same rules as creating). `expectedVersion` (optional): the ' +
    'note `version` you last saw; refused with 409 `VERSION_CONFLICT` if it changed meanwhile.',
});

export const noteListQuerySchema = habitNoteListQuerySchema.meta({
  description: 'Newest first; `limit` (1..100, default 20) and the `cursor` of the previous page.',
});

export const activityQuerySchema = habitActivityQuerySchema.meta({
  description: 'Newest first; `limit` (1..100, default 20) and the `cursor` of the previous page.',
});

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = z.iso.datetime();

export const habitNoteSchema = component(
  z.strictObject({
    id: z.uuid(),
    habitId: z.uuid(),
    localDate: localDate('The day the note is about.').nullable(),
    body: z.string(),
    version: z.int().min(1),
    createdAt: instant,
    updatedAt: instant,
  }),
  { id: 'HabitNote', description: 'A private note on a habit, optionally about one day.' },
);

export const habitNoteListSchema = component(paginatedSchema(habitNoteSchema), {
  id: 'HabitNoteList',
  description: 'A page of a habit’s notes, newest first.',
});

const activityBase = { id: z.uuid(), at: instant };

export const habitActivityItemSchema = component(
  z.discriminatedUnion('kind', [
    z.strictObject({
      ...activityBase,
      kind: z.literal('created'),
      startsOn: localDate('First day of the habit.'),
    }),
    z.strictObject({
      ...activityBase,
      kind: z.literal('check_in'),
      localDate: localDate('The day the check-in changed.'),
      action: z.enum(HABIT_CHECK_IN_ACTIONS),
      value: z.number().nullable(),
    }),
    z.strictObject({
      ...activityBase,
      kind: z.literal('schedule_change'),
      operation: z.enum(['create', 'split', 'replace']),
      effectiveFrom: localDate('First day the new rules apply.'),
      isCorrection: z.boolean(),
      reason: z.string().nullable(),
    }),
    z.strictObject({
      ...activityBase,
      kind: z.literal('note'),
      localDate: localDate('The day the note is about.').nullable(),
      body: z.string(),
    }),
  ]),
  {
    id: 'HabitActivityItem',
    description:
      'One entry of a habit’s activity log: its creation, a check-in that changed a day, a schedule change or a note (by creation). `id` is the source row’s id.',
  },
);

export const habitActivityListSchema = component(paginatedSchema(habitActivityItemSchema), {
  id: 'HabitActivityList',
  description: 'A page of a habit’s activity, newest first.',
});

export const habitNoteNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'HabitNoteNotFoundError',
    description:
      '404 `NOT_FOUND`: no such habit or note of yours — identical for one that does not exist, was deleted or belongs to someone else.',
  },
);

export const habitNoteConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'HABIT_ARCHIVED', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.literal('note_limit').optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'HabitNoteConflictError',
    description: `409: \`VERSION_CONFLICT\` (the note is not the \`expectedVersion\`), \`HABIT_ARCHIVED\` (restore the habit first) or \`CONFLICT\` with \`details.reason\` \`note_limit\` (a habit holds at most ${HABIT_NOTES_MAX_PER_HABIT} notes).`,
  },
);

export const habitNoteRefusedErrorSchema = component(
  errorEnvelopeWith(
    z.literal('DATE_IN_FUTURE'),
    z.strictObject({ today: localDate('Your today.') }).optional(),
  ),
  {
    id: 'HabitNoteRefusedError',
    description:
      '422 `DATE_IN_FUTURE`: the note’s day is after your today in your profile time zone.',
  },
);
