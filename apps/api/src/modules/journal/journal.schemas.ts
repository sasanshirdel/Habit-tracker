import { z } from 'zod';
import { JOURNAL_LIMITS } from '@habit/shared-types';
import {
  journalCalendarQuerySchema,
  journalEntryCreateSchema,
  journalEntryListQuerySchema,
  journalEntryUpdateSchema,
  journalExpectedVersionQuerySchema,
  journalTagRenameSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, paginatedSchema } from '../../openapi/index.js';

/**
 * Schemas of the journal routes (backlog P5-03, ADR-0051). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `journal.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });

export const journalEntryIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your journal entries.' });
export const journalTagIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your journal tags.' });
export const journalListParamsSchema = journalEntryListQuerySchema;
export const journalCalendarParamsSchema = journalCalendarQuerySchema;
export const journalExpectedVersionParamsSchema = journalExpectedVersionQuerySchema;

export const journalCreateBodySchema = journalEntryCreateSchema.meta({
  description:
    `A new entry for the local date \`entryDate\` (several per day are fine): optional \`title\` (≤ ${JOURNAL_LIMITS.titleMaxLength} characters, one line), ` +
    `\`body\` (≤ ${JOURNAL_LIMITS.bodyMaxLength} characters), optional \`mood\` 1..5, and up to ${JOURNAL_LIMITS.tagsPerEntryMax} tag names (created on first use, compared case-insensitively).`,
});

export const journalUpdateBodySchema = journalEntryUpdateSchema.meta({
  description:
    'Edits an entry: omitted fields keep their value, `tags` replaces the set. `expectedVersion` is required: the `version` you last saw (409 `VERSION_CONFLICT` with `details.currentVersion` when it changed — an offline edit never overwrites a newer one). An edit that changes nothing keeps the version.',
});

export const journalTagRenameBodySchema = journalTagRenameSchema.meta({
  description: 'The new name, 1..40 characters (case-insensitively unique among your tags).',
});

const range = z.strictObject({ start: z.int().min(0), end: z.int().min(0) });
const tagRef = z.strictObject({ id: z.uuid(), name: z.string() });

export const journalEntrySchema = component(
  z.strictObject({
    id: z.uuid(),
    entryDate: localDate('The local date the entry is about.'),
    title: z.string().nullable(),
    body: z.string(),
    mood: z.int().min(JOURNAL_LIMITS.moodMin).max(JOURNAL_LIMITS.moodMax).nullable(),
    tags: z.array(tagRef).meta({ description: 'By name.' }),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to edit or delete conditionally.' }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  {
    id: 'JournalEntry',
    description: 'One of your journal entries. Private: only you can read it.',
  },
);

export const journalEntrySummarySchema = component(
  z.strictObject({
    id: z.uuid(),
    entryDate: localDate('The local date the entry is about.'),
    title: z.string().nullable(),
    mood: z.int().min(JOURNAL_LIMITS.moodMin).max(JOURNAL_LIMITS.moodMax).nullable(),
    tags: z.array(tagRef),
    version: z.int().min(1),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
    snippet: z
      .strictObject({
        text: z.string(),
        ranges: z.array(range),
        cutStart: z.boolean(),
        cutEnd: z.boolean(),
      })
      .meta({
        description:
          'A short excerpt of the body around the first search match (or its start), whitespace collapsed; `ranges` are the matches in it (UTF-16 offsets, end exclusive).',
      }),
    titleRanges: z.array(range).meta({ description: 'Search matches in the title.' }),
    bodyLength: z.int().min(0),
  }),
  { id: 'JournalEntrySummary', description: 'An entry in a list: a snippet instead of the body.' },
);

export const journalEntryListSchema = component(paginatedSchema(journalEntrySummarySchema), {
  id: 'JournalEntryList',
  description: 'Your entries, newest entry date first (then newest created).',
});

export const journalCalendarSchema = component(
  z.strictObject({
    from: localDate('First date.'),
    to: localDate('Last date.'),
    days: z.array(
      z.strictObject({ date: localDate('A day with entries.'), count: z.int().min(1) }),
    ),
  }),
  {
    id: 'JournalCalendar',
    description: 'How many entries each day in the range has (days without entries are left out).',
  },
);

export const journalTagSchema = component(
  z.strictObject({
    id: z.uuid(),
    name: z.string(),
    entryCount: z.int().min(0),
    createdAt: instant('Created (UTC).'),
  }),
  { id: 'JournalTag', description: 'One of your journal tags (separate from task tags).' },
);

export const journalTagListSchema = component(z.strictObject({ data: z.array(journalTagSchema) }), {
  id: 'JournalTagList',
  description: 'Your journal tags, by name.',
});

export const journalNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'JournalNotFoundError',
    description:
      '404 `NOT_FOUND`: the entry or tag is not one of yours — missing and someone else’s look the same.',
  },
);

export const journalConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT', 'TAG_NAME_TAKEN']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.enum(['tag_limit']).optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'JournalConflictError',
    description:
      '409: `VERSION_CONFLICT` (the entry is no longer `expectedVersion`; `details.currentVersion`), `CONFLICT` with `details.reason` `tag_limit` (`details.limit` tags per user), or `TAG_NAME_TAKEN`.',
  },
);
