import { z } from 'zod';
import {
  FOCUS_ANALYTICS_RANGES,
  FOCUS_KINDS,
  FOCUS_LIMITS,
  FOCUS_STATUSES,
} from '@habit/shared-types';
import {
  focusActionSchema,
  focusAnalyticsQuerySchema,
  focusCompleteSchema,
  focusExtendSchema,
  focusHistoryQuerySchema,
  focusSettingsSaveSchema,
  focusStartSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the focus routes (backlog P5-01, ADR-0049). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `focus.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });
const count = z.int().min(0);
const version = z
  .int()
  .min(1)
  .meta({ description: 'Send as `expectedVersion` to act conditionally.' });

export const focusSessionIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your focus sessions.' });
export const focusHistoryParamsSchema = focusHistoryQuerySchema;
export const focusAnalyticsParamsSchema = focusAnalyticsQuerySchema;

export const focusSettingsBodySchema = focusSettingsSaveSchema.meta({
  description:
    'The whole timer configuration: focus 5–120, short break 1–60, long break 1–60 minutes, a long ' +
    'break every 2–12 focus blocks, daily target 0–960 minutes (0 = none). `expectedVersion` ' +
    '(optional; the defaults are version 0): 409 `VERSION_CONFLICT` if they changed.',
});

export const focusStartBodySchema = focusStartSchema.meta({
  description:
    'Starts a segment now, on the server clock. `kind` defaults to `focus`; `plannedMinutes` ' +
    'defaults to your settings for that kind. Only focus blocks link `taskId` / `goalId` (yours, ' +
    'not deleted — 404 — and not archived — 409 `TASK_ARCHIVED` / `GOAL_ARCHIVED`). While another ' +
    'segment is active: 409 `CONFLICT` (`session_active`).',
});

export const focusActionBodySchema = focusActionSchema.meta({
  description: '`expectedVersion` (optional): 409 `VERSION_CONFLICT` if the session changed.',
});
export const focusCompleteBodySchema = focusCompleteSchema.meta({
  description:
    'Finishes now, crediting the time counted so far (capped at the plan). Finishing a segment ' +
    'that already ran out changes nothing. `note` (optional, ≤ 500 characters).',
});
export const focusExtendBodySchema = focusExtendSchema.meta({
  description: `Adds 1–60 minutes to the plan (a segment lasts at most ${FOCUS_LIMITS.maxPlannedMinutes} minutes).`,
});

const linkRef = z.strictObject({ id: z.uuid(), title: z.string() });

export const focusSessionSchema = component(
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(FOCUS_KINDS),
    status: z.enum(FOCUS_STATUSES),
    task: linkRef.nullable(),
    goal: linkRef.nullable(),
    startedAt: instant('Started (UTC, server clock).'),
    endedAt: instant('Ended (UTC); a segment that ran out ends at its natural end.').nullable(),
    plannedMinutes: z.int().min(1).max(FOCUS_LIMITS.maxPlannedMinutes),
    actualSeconds: count
      .nullable()
      .meta({ description: 'Counted time, capped at the plan; `null` while active.' }),
    pausedMs: count.meta({ description: 'Ended pauses, in milliseconds.' }),
    pausedAt: instant('Start of the current pause; `null` while running or ended.').nullable(),
    interruptions: count.meta({ description: 'Number of pauses.' }),
    note: z.string().nullable(),
    version,
  }),
  {
    id: 'FocusSession',
    description:
      'One timer segment: a focus block or a break. The remaining time is `plannedMinutes` minus the time since `startedAt`, less `pausedMs` and any open pause — computed from timestamps, so a sleeping tab loses nothing.',
  },
);

export const focusSettingsSchema = component(
  z.strictObject({
    focusMinutes: z.int(),
    shortBreakMinutes: z.int(),
    longBreakMinutes: z.int(),
    longBreakEvery: z.int(),
    dailyTargetMinutes: z.int(),
    autoStartBreaks: z.boolean(),
    soundEnabled: z.boolean(),
    version: z.int().min(0).meta({ description: '0 = the defaults (never saved).' }),
    updatedAt: instant('Last saved (UTC); `null` = the defaults.').nullable(),
  }),
  { id: 'FocusSettings', description: 'Your Pomodoro settings.' },
);

export const focusStateSchema = component(
  z.strictObject({
    serverNow: instant('The server clock when this was read.'),
    timeZone: z.string(),
    active: focusSessionSchema.nullable(),
    lastEnded: focusSessionSchema.nullable(),
    settings: focusSettingsSchema,
    today: z.strictObject({
      date: localDate('Today in your profile time zone.'),
      focusSeconds: count,
      completedSessions: count,
      abandonedSessions: count,
      targetMinutes: count,
      targetPercent: z.int().min(0).max(100).nullable(),
    }),
    cycle: z.strictObject({
      completedInCycle: count,
      nextBreakKind: z.enum(['short_break', 'long_break']),
    }),
  }),
  {
    id: 'FocusState',
    description:
      'The timer now: the active segment (a segment that ran out or was paused 12 hours was settled first), the last ended one, your settings, today’s focus against your target, and the Pomodoro cycle.',
  },
);

export const focusSessionListSchema = component(
  z.strictObject({
    items: z.array(focusSessionSchema),
    nextCursor: z.string().nullable(),
    totals: z.strictObject({
      focusSeconds: count,
      completedSessions: count,
      abandonedSessions: count,
    }),
    from: localDate('First date of the range.'),
    to: localDate('Last date of the range.'),
  }),
  { id: 'FocusSessionList', description: 'Ended segments of a date range, newest first.' },
);

export const focusNotFoundErrorSchema = component(
  errorEnvelopeWith(
    z.literal('NOT_FOUND'),
    z.strictObject({ resource: z.enum(['session', 'task', 'goal']) }).optional(),
  ),
  {
    id: 'FocusNotFoundError',
    description:
      '404 `NOT_FOUND`: the session, task or goal (`details.resource`) is not one of yours — missing and someone else’s look the same.',
  },
);

export const focusConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT', 'TASK_ARCHIVED', 'GOAL_ARCHIVED']),
    z
      .strictObject({
        currentVersion: z.int().min(0).optional(),
        reason: z
          .enum([
            'session_active',
            'session_ended',
            'already_paused',
            'not_paused',
            'phase_over',
            'extend_limit',
            'invalid_input',
          ])
          .optional(),
        activeId: z.uuid().optional(),
      })
      .optional(),
  ),
  {
    id: 'FocusConflictError',
    description:
      '409: `VERSION_CONFLICT` (`details.currentVersion`), `TASK_ARCHIVED` / `GOAL_ARCHIVED`, or `CONFLICT` with `details.reason`: `session_active` (another segment is running, `details.activeId`), `session_ended`, `already_paused`, `not_paused`, `phase_over` (it already ran out — only finishing is allowed), `extend_limit`.',
  },
);

const seconds = (description: string) => count.meta({ description });
const analyticsLink = z.strictObject({
  id: z.uuid(),
  title: z.string().nullable().meta({ description: '`null` once the task or goal is purged.' }),
  focusSeconds: count,
  completedBlocks: count,
});

export const focusAnalyticsSchema = component(
  z.strictObject({
    range: z.enum(FOCUS_ANALYTICS_RANGES),
    from: localDate('First date of the range.'),
    to: localDate('Last date of the range.'),
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    dayCount: z.int().min(1),
    focusSeconds: seconds('Counted seconds of completed focus blocks, spread over local days.'),
    completedBlocks: count,
    abandonedBlocks: count,
    startedBlocks: count,
    completionPercent: z.int().min(0).max(100).nullable(),
    plannedSeconds: seconds('Planned length of the blocks started in the range.'),
    completedSeconds: seconds('Counted seconds of the completed blocks started in the range.'),
    averageBlockSeconds: count.nullable(),
    dailyAverageSeconds: count,
    activeDays: count,
    target: z.strictObject({
      dailyTargetMinutes: count,
      daysMet: count,
      currentStreak: count,
      longestStreak: count,
    }),
    bestDay: z.strictObject({ date: z.iso.date(), focusSeconds: count }).nullable(),
    days: z.array(
      z.strictObject({
        date: z.iso.date(),
        focusSeconds: count,
        completedBlocks: count,
        abandonedBlocks: count,
        metTarget: z.boolean(),
      }),
    ),
    weeks: z.array(
      z.strictObject({
        start: z.iso.date(),
        end: z.iso.date(),
        focusSeconds: count,
        completedBlocks: count,
      }),
    ),
    hours: z.array(count).length(24).meta({ description: 'Focus seconds by local hour 0–23.' }),
    topTasks: z.array(analyticsLink),
    topGoals: z.array(analyticsLink),
    previous: z.strictObject({
      from: z.iso.date(),
      to: z.iso.date(),
      focusSeconds: count,
      completedBlocks: count,
      abandonedBlocks: count,
    }),
    trendPercent: z.int().nullable(),
  }),
  {
    id: 'FocusAnalytics',
    description:
      'Focus analytics of a range of local dates (ADR-0050). Breaks never count; abandoned blocks count as blocks but add no time; a block that ran out is credited its plan; a block crossing midnight is split between the days; block counts go to the day a block started.',
  },
);
