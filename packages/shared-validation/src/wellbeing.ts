import { z } from 'zod';
import { habitDateSchema, multiLineText } from './habits.js';

/**
 * Input rules of wellbeing check-ins (backlog P5-05, ADR-0053), shared by the API and the web
 * check-in. The limits repeat `@habit/shared-types` `WELLBEING_LIMITS` (a test in the API keeps
 * them equal).
 */
export const WELLBEING_VALIDATION_LIMITS = {
  scaleMin: 1,
  scaleMax: 5,
  noteMaxLength: 500,
  rangeMaxDays: 366,
  rangeDefaultDays: 30,
} as const;

const L = WELLBEING_VALIDATION_LIMITS;

/** One metric: an integer 1..5, or `null` (not recorded). */
export const wellbeingScaleSchema = z.number().int().min(L.scaleMin).max(L.scaleMax).nullable();
/** Optional note, ≤ 500 characters (line breaks kept); blank or `null` → `null`. */
export const wellbeingNoteSchema = multiLineText(L.noteMaxLength, true).nullable();

const atLeastOne = (r: { mood?: number | null; energy?: number | null; stress?: number | null }) =>
  (r.mood ?? null) !== null || (r.energy ?? null) !== null || (r.stress ?? null) !== null;
const NEED_ONE = 'Record at least one of mood, energy or stress';

/** `PUT /wellbeing/settings`: opting in needs `consent: true`; opting out may delete the data. */
export const wellbeingSettingsSaveSchema = z
  .strictObject({
    enabled: z.boolean(),
    consent: z.boolean().optional(),
    deleteData: z.boolean().optional(),
  })
  .superRefine((s, ctx) => {
    if (s.enabled && s.consent !== true) {
      ctx.addIssue({ code: 'custom', path: ['consent'], message: 'Opting in needs consent' });
    }
    if (s.enabled && s.deleteData === true) {
      ctx.addIssue({ code: 'custom', path: ['deleteData'], message: 'Only when opting out' });
    }
  });
export type WellbeingSettingsSaveInput = z.input<typeof wellbeingSettingsSaveSchema>;
export type WellbeingSettingsSaveRequest = z.output<typeof wellbeingSettingsSaveSchema>;

/** `POST /wellbeing/records`: any of the metrics (at least one), an optional note and instant. */
export const moodRecordCreateSchema = z
  .strictObject({
    recordedAt: z.iso.datetime({ offset: true }).optional(),
    mood: wellbeingScaleSchema.optional().transform((v) => v ?? null),
    energy: wellbeingScaleSchema.optional().transform((v) => v ?? null),
    stress: wellbeingScaleSchema.optional().transform((v) => v ?? null),
    note: wellbeingNoteSchema.optional().transform((v) => v ?? null),
  })
  .refine(atLeastOne, { message: NEED_ONE, path: ['mood'] });
export type MoodRecordCreateInput = z.input<typeof moodRecordCreateSchema>;
export type MoodRecordCreateRequest = z.output<typeof moodRecordCreateSchema>;

/** `PATCH /wellbeing/records/{id}`: omitted fields keep their value; `null` clears one. */
export const moodRecordUpdateSchema = z
  .strictObject({
    mood: wellbeingScaleSchema.optional(),
    energy: wellbeingScaleSchema.optional(),
    stress: wellbeingScaleSchema.optional(),
    note: wellbeingNoteSchema.optional(),
  })
  .refine((r) => Object.keys(r).length > 0, { message: 'Nothing to change' });
export type MoodRecordUpdateInput = z.input<typeof moodRecordUpdateSchema>;
export type MoodRecordUpdateRequest = z.output<typeof moodRecordUpdateSchema>;

/** Days from `from` to `to`, both included. */
export const wellbeingDayCount = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

/**
 * `GET /wellbeing/records` and `/wellbeing/summary`: `from` / `to` local dates (profile zone), at
 * most 366 days, `from` ≤ `to`. Both optional: the server fills the last 30 days to today.
 */
export const wellbeingRangeQuerySchema = z
  .strictObject({ from: habitDateSchema.optional(), to: habitDateSchema.optional() })
  .superRefine((q, ctx) => {
    if (q.from === undefined || q.to === undefined) return;
    const days = wellbeingDayCount(q.from, q.to);
    if (days < 1 || days > L.rangeMaxDays) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: `from must be on or before to, at most ${L.rangeMaxDays} days`,
      });
    }
  });
export type WellbeingRangeQuery = z.output<typeof wellbeingRangeQuerySchema>;
