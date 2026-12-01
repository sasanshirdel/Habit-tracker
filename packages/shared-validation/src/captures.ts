import { z } from 'zod';
import { habitDateSchema, multiLineText } from './habits.js';
import { paginationQuerySchema } from './pagination.js';
import { taskPrioritySchema } from './tasks.js';

/**
 * Input rules of quick capture (backlog P5-04, ADR-0052), shared by the API and the web dialog.
 * The limits repeat `@habit/shared-types` `CAPTURE_LIMITS` (a test in the API keeps them equal).
 */
export const CAPTURE_VALIDATION_LIMITS = {
  textMaxLength: 2_000,
  listDefault: 50,
  listMax: 100,
} as const;

const L = CAPTURE_VALIDATION_LIMITS;

/** The captured text: 1..2000 characters after trimming, line breaks kept. */
export const captureTextSchema = multiLineText(L.textMaxLength, false).pipe(z.string());

/** `POST /captures`: just the text (fast path, minimal validation). */
export const captureCreateSchema = z.strictObject({ text: captureTextSchema });
export type CaptureCreateInput = z.input<typeof captureCreateSchema>;
export type CaptureCreateRequest = z.output<typeof captureCreateSchema>;

/** `PATCH /captures/{id}`: new text; `expectedVersion` is required. */
export const captureUpdateSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
  text: captureTextSchema,
});
export type CaptureUpdateInput = z.input<typeof captureUpdateSchema>;
export type CaptureUpdateRequest = z.output<typeof captureUpdateSchema>;

/** Optional overrides of a conversion to a task. */
export const captureTaskOverridesSchema = z.strictObject({
  dueDate: habitDateSchema.nullable().optional(),
  priority: taskPrioritySchema.optional(),
});
/** Optional overrides of a conversion to a journal entry. */
export const captureJournalOverridesSchema = z.strictObject({
  entryDate: habitDateSchema.optional(),
});

/** `POST /captures/{id}/convert`. */
export const captureConvertSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('task'),
    expectedVersion: z.number().int().min(1).optional(),
    overrides: captureTaskOverridesSchema.optional().transform((v) => v ?? {}),
  }),
  z.strictObject({
    kind: z.literal('journal'),
    expectedVersion: z.number().int().min(1).optional(),
    overrides: captureJournalOverridesSchema.optional().transform((v) => v ?? {}),
  }),
]);
export type CaptureConvertInput = z.input<typeof captureConvertSchema>;
export type CaptureConvertRequest = z.output<typeof captureConvertSchema>;

/** `POST /captures/{id}/discard` and `/restore`: optional `expectedVersion`. */
export const captureVersionBodySchema = z.strictObject({
  expectedVersion: z.number().int().min(1).optional(),
});
export type CaptureVersionBody = z.output<typeof captureVersionBodySchema>;

/** `?expectedVersion=` of a delete (optional). */
export const captureExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type CaptureExpectedVersionQuery = z.output<typeof captureExpectedVersionQuerySchema>;

/** `GET /captures?status&limit&cursor`: newest first; `status` defaults to `inbox`. */
export const captureListQuerySchema = z.strictObject({
  ...paginationQuerySchema.shape,
  limit: z.coerce.number().int().min(1).max(L.listMax).default(L.listDefault),
  status: z.enum(['inbox', 'converted', 'discarded']).default('inbox'),
});
export type CaptureListQuery = z.output<typeof captureListQuerySchema>;

/**
 * Splits a capture into a task title and notes: the first non-blank line (whitespace collapsed)
 * is the title, cut to `titleMax` characters with an ellipsis; the remaining lines are the notes.
 * When the first line had to be cut, the notes keep the whole text so nothing is lost.
 */
export function splitCaptureForTask(
  text: string,
  titleMax = 200,
): { title: string; notes: string | null } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const head = (first === -1 ? '' : lines[first]!).replace(/\s+/gu, ' ').trim();
  const rest = (first === -1 ? '' : lines.slice(first + 1).join('\n')).trim();
  const chars = Array.from(head);
  if (chars.length <= titleMax) return { title: head, notes: rest === '' ? null : rest };
  return {
    title: `${chars
      .slice(0, titleMax - 1)
      .join('')
      .trimEnd()}…`,
    notes: text.trim(),
  };
}
