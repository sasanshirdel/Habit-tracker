import { z } from 'zod';
import { WELLBEING_LIMITS } from '@habit/shared-types';
import {
  moodRecordCreateSchema,
  moodRecordUpdateSchema,
  wellbeingRangeQuerySchema,
  wellbeingSettingsSaveSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the wellbeing routes (backlog P5-05, ADR-0053). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `wellbeing.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });
const scale = (what: string) =>
  z
    .int()
    .min(WELLBEING_LIMITS.scaleMin)
    .max(WELLBEING_LIMITS.scaleMax)
    .nullable()
    .meta({ description: `${what}, 1 (low) .. 5 (high), or null when not recorded.` });
const average = (what: string) =>
  z
    .number()
    .nullable()
    .meta({ description: `Average ${what} (2 decimals), null when none.` });

export const moodRecordIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your check-ins.' });
export const wellbeingRangeParamsSchema = wellbeingRangeQuerySchema;

export const wellbeingSettingsBodySchema = wellbeingSettingsSaveSchema.meta({
  description:
    'Opt in (`enabled: true` with `consent: true`; the consent time is recorded) or out (`enabled: false`). Opting out keeps your check-ins unless `deleteData: true`, which deletes them all.',
});
export const moodRecordCreateBodySchema = moodRecordCreateSchema.meta({
  description: `A check-in: \`mood\`, \`energy\` and \`stress\` 1..5 (each optional, at least one), an optional \`note\` (≤ ${WELLBEING_LIMITS.noteMaxLength} characters) and \`recordedAt\` (default now; not in the future). At most ${WELLBEING_LIMITS.recordsPerDayMax} per local day.`,
});
export const moodRecordUpdateBodySchema = moodRecordUpdateSchema.meta({
  description:
    'Edits a check-in: omitted fields keep their value, `null` clears one (at least one metric must stay set).',
});

export const wellbeingSettingsSchema = component(
  z.strictObject({
    enabled: z.boolean().meta({ description: 'False until you opt in.' }),
    consentedAt: instant('When you last opted in (UTC); null if never.').nullable(),
    recordCount: z.int().min(0).meta({ description: 'How many check-ins you keep.' }),
  }),
  { id: 'WellbeingSettings', description: 'Whether wellbeing tracking is on for you.' },
);

export const moodRecordSchema = component(
  z.strictObject({
    id: z.uuid(),
    recordedAt: instant('When the check-in is about (UTC).'),
    localDate: localDate('Local date of `recordedAt` in your profile time zone.'),
    mood: scale('Mood'),
    energy: scale('Energy'),
    stress: scale('Stress'),
    note: z.string().nullable(),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'MoodRecord', description: 'One of your check-ins. Private: only you can read it.' },
);

export const moodRecordListSchema = component(
  z.strictObject({
    from: localDate('First date.'),
    to: localDate('Last date.'),
    data: z.array(moodRecordSchema),
  }),
  { id: 'MoodRecordList', description: 'Your check-ins in the range, newest first.' },
);

export const wellbeingSummarySchema = component(
  z.strictObject({
    from: localDate('First date.'),
    to: localDate('Last date.'),
    days: z.array(
      z.strictObject({
        date: localDate('A day with check-ins.'),
        count: z.int().min(1),
        mood: average('mood'),
        energy: average('energy'),
        stress: average('stress'),
      }),
    ),
  }),
  {
    id: 'WellbeingSummary',
    description: 'Per-day averages in the range, oldest first (days without check-ins left out).',
  },
);

export const wellbeingBulkDeleteSchema = component(z.strictObject({ deleted: z.int().min(0) }), {
  id: 'WellbeingBulkDelete',
  description: 'How many check-ins were deleted.',
});

export const wellbeingNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'WellbeingNotFoundError',
    description:
      '404 `NOT_FOUND`: not one of your check-ins — missing and someone else’s look the same.',
  },
);

export const wellbeingDisabledErrorSchema = component(
  errorEnvelopeWith(
    z.literal('FORBIDDEN'),
    z.strictObject({ reason: z.literal('wellbeing_disabled') }),
  ),
  {
    id: 'WellbeingDisabledError',
    description:
      '403 `FORBIDDEN` with `details.reason` `wellbeing_disabled`: you have not opted in.',
  },
);

export const wellbeingConflictErrorSchema = component(
  errorEnvelopeWith(
    z.literal('CONFLICT'),
    z.strictObject({ reason: z.literal('daily_limit'), limit: z.int().min(1) }),
  ),
  {
    id: 'WellbeingConflictError',
    description: `409 \`CONFLICT\` with \`details.reason\` \`daily_limit\`: the day already has ${WELLBEING_LIMITS.recordsPerDayMax} check-ins.`,
  },
);
