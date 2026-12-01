import { z } from 'zod';
import { habitDateSchema, multiLineText, singleLineText } from './habits.js';
import { paginationQuerySchema } from './pagination.js';

/**
 * Input rules of the journal (backlog P5-03, ADR-0051), shared by the API and the web editor. The
 * limits repeat `@habit/shared-types` `JOURNAL_LIMITS` (a test in the API keeps them equal).
 */
export const JOURNAL_VALIDATION_LIMITS = {
  titleMaxLength: 200,
  bodyMaxLength: 20_000,
  tagNameMaxLength: 40,
  tagsPerEntryMax: 20,
  moodMin: 1,
  moodMax: 5,
  searchMaxLength: 200,
  listDefault: 20,
  listMax: 50,
  calendarMaxDays: 92,
} as const;

const L = JOURNAL_VALIDATION_LIMITS;

/** Optional title, 1..200 characters on one line; blank → `null`. */
export const journalTitleSchema = z
  .union([
    z
      .string()
      .regex(/^\s*$/u)
      .transform(() => null),
    singleLineText(L.titleMaxLength),
  ])
  .nullable()
  .transform((v) => v ?? null);
/** The body, up to 20,000 characters (line breaks kept); blank → `''`. */
export const journalBodySchema = multiLineText(L.bodyMaxLength, true).transform((v) => v ?? '');
/** Optional mood 1..5, or `null`. */
export const journalMoodSchema = z.number().int().min(L.moodMin).max(L.moodMax).nullable();
/** A tag name, 1..40 characters on one line (compared case-insensitively). */
export const journalTagNameSchema = singleLineText(L.tagNameMaxLength);

/** The case-insensitive key of a (normalised) journal tag name; unique per user. */
export function journalTagKey(name: string): string {
  return name.toLowerCase();
}

/** Up to 20 tag names; duplicates (case-insensitive) collapse to the first spelling. */
export const journalTagNamesSchema = z
  .array(journalTagNameSchema)
  .max(L.tagsPerEntryMax)
  .transform((names) => {
    const seen = new Set<string>();
    return names.filter((name) => {
      const key = journalTagKey(name);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

/** `POST /journal/entries`. */
export const journalEntryCreateSchema = z.strictObject({
  entryDate: habitDateSchema,
  title: journalTitleSchema.optional().transform((v) => v ?? null),
  body: journalBodySchema.optional().transform((v) => v ?? ''),
  mood: journalMoodSchema.optional().transform((v) => v ?? null),
  tags: journalTagNamesSchema.optional().transform((v) => v ?? []),
});
export type JournalEntryCreateInput = z.input<typeof journalEntryCreateSchema>;
export type JournalEntryCreateRequest = z.output<typeof journalEntryCreateSchema>;

/**
 * `PATCH /journal/entries/{id}`: omitted fields keep their value; `tags` replaces the set.
 * `expectedVersion` is required, so a stale (offline) edit can never overwrite a newer one.
 */
export const journalEntryUpdateSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
  entryDate: habitDateSchema.optional(),
  title: journalTitleSchema.optional(),
  body: journalBodySchema.optional(),
  mood: journalMoodSchema.optional(),
  tags: journalTagNamesSchema.optional(),
});
export type JournalEntryUpdateInput = z.input<typeof journalEntryUpdateSchema>;
export type JournalEntryUpdateRequest = z.output<typeof journalEntryUpdateSchema>;

const dayCount = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

/** `GET /journal/entries?q&tag&from&to&mood&limit&cursor`: newest entry date first. */
export const journalEntryListQuerySchema = z
  .strictObject({
    ...paginationQuerySchema.shape,
    limit: z.coerce.number().int().min(1).max(L.listMax).default(L.listDefault),
    q: z.string().max(L.searchMaxLength).optional(),
    tag: z.uuid().optional(),
    from: habitDateSchema.optional(),
    to: habitDateSchema.optional(),
    mood: z.coerce.number().int().min(L.moodMin).max(L.moodMax).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.from !== undefined && q.to !== undefined && q.from > q.to) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'from must be on or before to' });
    }
  });
export type JournalEntryListQuery = z.output<typeof journalEntryListQuerySchema>;

/** `GET /journal/calendar?from&to`: at most 92 days (a Gregorian or Solar Hijri month view). */
export const journalCalendarQuerySchema = z
  .strictObject({ from: habitDateSchema, to: habitDateSchema })
  .superRefine((q, ctx) => {
    const days = dayCount(q.from, q.to);
    if (days < 1 || days > L.calendarMaxDays) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: `from must be on or before to, at most ${L.calendarMaxDays} days`,
      });
    }
  });
export type JournalCalendarQuery = z.output<typeof journalCalendarQuerySchema>;

/** `PATCH /journal/tags/{id}`. */
export const journalTagRenameSchema = z.strictObject({ name: journalTagNameSchema });
export type JournalTagRenameRequest = z.output<typeof journalTagRenameSchema>;

/** `?expectedVersion=` of an entry delete (optional). */
export const journalExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type JournalExpectedVersionQuery = z.output<typeof journalExpectedVersionQuerySchema>;
