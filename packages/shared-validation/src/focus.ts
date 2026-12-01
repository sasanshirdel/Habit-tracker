import { z } from 'zod';
import { habitDateSchema, multiLineText } from './habits.js';
import { CURSOR_MAX_LENGTH } from './pagination.js';

/**
 * Input rules of focus sessions (backlog P5-01, ADR-0049), shared by the API and the web timer.
 * The value lists repeat `@habit/shared-types` (a test in the API keeps them equal).
 */
export const FOCUS_KIND_VALUES = ['focus', 'short_break', 'long_break'] as const;
export const FOCUS_VALIDATION_LIMITS = {
  focusMinutes: { min: 5, max: 120, default: 25 },
  shortBreakMinutes: { min: 1, max: 60, default: 5 },
  longBreakMinutes: { min: 1, max: 60, default: 15 },
  longBreakEvery: { min: 2, max: 12, default: 4 },
  dailyTargetMinutes: { min: 0, max: 960, default: 120 },
} as const;
const EXTEND = { min: 1, max: 60 } as const;
const NOTE_MAX = 500;
const HISTORY = { default: 20, max: 100 } as const;

const bounded = (key: keyof typeof FOCUS_VALIDATION_LIMITS) =>
  z.number().int().min(FOCUS_VALIDATION_LIMITS[key].min).max(FOCUS_VALIDATION_LIMITS[key].max);
const expectedVersion = z.number().int().min(1).optional();

export const focusKindSchema = z.enum(FOCUS_KIND_VALUES);
/** An optional note on a session: up to 500 characters, blank = `null`. */
export const focusNoteSchema = multiLineText(NOTE_MAX, true)
  .nullable()
  .transform((v) => v ?? null);

/**
 * `PUT /focus/settings`: the whole timer configuration. `expectedVersion` (optional) refuses a
 * stale save (the defaults are version 0, so the first save may send 0).
 */
export const focusSettingsSaveSchema = z.strictObject({
  focusMinutes: bounded('focusMinutes'),
  shortBreakMinutes: bounded('shortBreakMinutes'),
  longBreakMinutes: bounded('longBreakMinutes'),
  longBreakEvery: bounded('longBreakEvery'),
  dailyTargetMinutes: bounded('dailyTargetMinutes'),
  autoStartBreaks: z.boolean(),
  soundEnabled: z.boolean(),
  expectedVersion: z.number().int().min(0).optional(),
});
export type FocusSettingsSaveInput = z.input<typeof focusSettingsSaveSchema>;
export type FocusSettingsSaveRequest = z.output<typeof focusSettingsSaveSchema>;

/**
 * `POST /focus/sessions`: starts a segment now (server clock). `plannedMinutes` defaults to the
 * settings for `kind` and must stay within that kind's bounds; only focus blocks link a task or a
 * goal.
 */
export const focusStartSchema = z
  .strictObject({
    kind: focusKindSchema.default('focus'),
    plannedMinutes: z.number().int().min(1).max(120).optional(),
    taskId: z.uuid().nullable().optional(),
    goalId: z.uuid().nullable().optional(),
    note: focusNoteSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const limits =
      FOCUS_VALIDATION_LIMITS[
        value.kind === 'focus'
          ? 'focusMinutes'
          : value.kind === 'short_break'
            ? 'shortBreakMinutes'
            : 'longBreakMinutes'
      ];
    if (
      value.plannedMinutes !== undefined &&
      (value.plannedMinutes < limits.min || value.plannedMinutes > limits.max)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['plannedMinutes'],
        message: `Must be ${limits.min}–${limits.max} for ${value.kind}`,
      });
    }
    if (value.kind !== 'focus') {
      for (const key of ['taskId', 'goalId'] as const) {
        if (value[key]) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'Only focus blocks link' });
        }
      }
    }
  });
export type FocusStartInput = z.input<typeof focusStartSchema>;
export type FocusStartRequest = z.output<typeof focusStartSchema>;

/** Body of pause / resume / abandon. */
export const focusActionSchema = z.strictObject({ expectedVersion });
export type FocusActionRequest = z.output<typeof focusActionSchema>;

/** `POST /focus/sessions/{id}/complete`: finish now (a note may be added). */
export const focusCompleteSchema = z.strictObject({
  expectedVersion,
  note: focusNoteSchema.optional(),
});
export type FocusCompleteRequest = z.output<typeof focusCompleteSchema>;

/** `POST /focus/sessions/{id}/extend`: adds minutes to the planned length. */
export const focusExtendSchema = z.strictObject({
  minutes: z.number().int().min(EXTEND.min).max(EXTEND.max),
  expectedVersion,
});
export type FocusExtendRequest = z.output<typeof focusExtendSchema>;

/**
 * `GET /focus/sessions?from&to&kind&limit&cursor`: newest first. Dates are local to the profile
 * time zone (by start); `to` defaults to today and `from` to 29 days before `to`.
 */
export const focusHistoryQuerySchema = z.strictObject({
  from: habitDateSchema.optional(),
  to: habitDateSchema.optional(),
  kind: focusKindSchema.default('focus'),
  limit: z.coerce.number().int().min(1).max(HISTORY.max).default(HISTORY.default),
  cursor: z.string().min(1).max(CURSOR_MAX_LENGTH).optional(),
});
export type FocusHistoryQuery = z.output<typeof focusHistoryQuerySchema>;

/** Ranges of `GET /focus/analytics` (repeats `@habit/shared-types`, tested in the API). */
export const FOCUS_ANALYTICS_RANGE_VALUES = ['7d', '30d', '90d', 'custom'] as const;
/** The longest custom analytics range, in days. */
export const FOCUS_ANALYTICS_MAX_DAYS = 366;

/**
 * `GET /focus/analytics?range&from&to` (ADR-0050): `range` defaults to `7d` (the last 7 days to
 * today); `custom` needs `from` and `to` (local dates, at most 366 days, `from` ≤ `to`), which the
 * other ranges refuse.
 */
export const focusAnalyticsQuerySchema = z
  .strictObject({
    range: z.enum(FOCUS_ANALYTICS_RANGE_VALUES).default('7d'),
    from: habitDateSchema.optional(),
    to: habitDateSchema.optional(),
  })
  .superRefine((q, ctx) => {
    if (q.range !== 'custom') {
      if (q.from !== undefined || q.to !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['from'],
          message: 'from and to are only for range=custom',
        });
      }
      return;
    }
    if (q.from === undefined || q.to === undefined) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'range=custom needs from and to' });
      return;
    }
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1;
    if (days < 1 || days > FOCUS_ANALYTICS_MAX_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: `from must be on or before to, at most ${FOCUS_ANALYTICS_MAX_DAYS} days`,
      });
    }
  });
export type FocusAnalyticsQuery = z.output<typeof focusAnalyticsQuerySchema>;
