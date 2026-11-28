/**
 * Deterministic sample data for the landing-page mockups (ADR-0033). Nothing here is a user's
 * data or a live number: every mockup that shows it is labelled "Sample data". Fixed values and a
 * seeded generator keep server and client renders identical (no hydration mismatch) and keep
 * screenshots stable.
 */

export type SampleStatus = 'completed' | 'missed' | 'skipped' | 'due' | 'paused' | 'notScheduled';

export const SAMPLE_STATUSES: readonly SampleStatus[] = [
  'completed',
  'missed',
  'skipped',
  'due',
  'paused',
  'notScheduled',
];

export type SampleHabitKey = 'read' | 'walk' | 'meditate' | 'phone' | 'run';

export interface SampleHabitWeek {
  key: SampleHabitKey;
  /** One status per day, in the order the week is displayed (week start first). */
  days: readonly SampleStatus[];
  /** Partial progress for the numeric habit and the "times per week" habit. */
  progress?: { done: number; target: number };
}

/** The weekly record mockup: the last column is "today" (still Due until the day ends). */
export const SAMPLE_WEEK: readonly SampleHabitWeek[] = [
  {
    key: 'read',
    days: ['completed', 'completed', 'missed', 'completed', 'completed', 'completed', 'due'],
  },
  {
    key: 'walk',
    days: ['completed', 'completed', 'completed', 'skipped', 'completed', 'completed', 'due'],
    progress: { done: 6240, target: 8000 },
  },
  {
    key: 'meditate',
    days: ['completed', 'paused', 'paused', 'completed', 'completed', 'completed', 'completed'],
  },
  {
    key: 'phone',
    days: ['completed', 'missed', 'completed', 'completed', 'completed', 'completed', 'due'],
  },
  {
    key: 'run',
    days: [
      'completed',
      'notScheduled',
      'completed',
      'notScheduled',
      'notScheduled',
      'notScheduled',
      'due',
    ],
    progress: { done: 2, target: 3 },
  },
];

/** Consistency mockup figures. */
export const SAMPLE_CONSISTENCY = { rate: 0.86, currentStreak: 12, longestStreak: 31 } as const;

/** Mulberry32: a tiny seeded PRNG, so the "random" heat grid is the same everywhere. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const HEAT_WEEKS = 12;

/** 12 weeks × 7 days of intensity levels 0–4, trending upward (habits settling in). */
export function sampleHeatGrid(seed = 1405): number[][] {
  const random = seededRandom(seed);
  return Array.from({ length: HEAT_WEEKS }, (_, week) =>
    Array.from({ length: 7 }, () => {
      const trend = week / (HEAT_WEEKS - 1);
      const value = random() * 0.75 + trend * 0.45;
      return Math.max(0, Math.min(4, Math.floor(value * 4.2)));
    }),
  );
}

export type WeekStart = 'monday' | 'saturday';

/** The week start each locale shows in the mockups (the app lets the user choose). */
export function weekStartFor(locale: string): WeekStart {
  return locale === 'fa' ? 'saturday' : 'monday';
}

const DAY_MS = 86_400_000;

/** Seven UTC-midnight dates of the week that starts on or before `isoDate`. */
export function weekContaining(isoDate: string, weekStart: WeekStart): Date[] {
  const date = new Date(`${isoDate}T00:00:00Z`);
  const startDay = weekStart === 'monday' ? 1 : 6;
  const offset = (date.getUTCDay() - startDay + 7) % 7;
  const first = date.getTime() - offset * DAY_MS;
  return Array.from({ length: 7 }, (_, i) => new Date(first + i * DAY_MS));
}

/** Short weekday names in display order for a locale. */
export function weekdayNames(locale: string, weekStart: WeekStart): string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  return weekContaining('2026-03-21', weekStart).map((d) => format.format(d));
}

/**
 * The schedule-change mockup: two weeks on "weekdays", then two weeks on "every day" from the
 * effective date (the first day of a week in the shown locale).
 */
export interface ScheduleDay {
  scheduled: boolean;
  status: SampleStatus;
}

export const SCHEDULE_SAMPLE_DATE = '2026-10-14';

export function sampleScheduleChange(weekStart: WeekStart): {
  effective: Date;
  lastBefore: Date;
  weeks: { before: boolean; days: ScheduleDay[] }[];
} {
  const changeWeek = weekContaining(SCHEDULE_SAMPLE_DATE, weekStart);
  const effective = changeWeek[0] as Date;
  const random = seededRandom(33);
  const weeks = [-2, -1, 0, 1].map((w) => {
    const before = w < 0;
    const days = Array.from({ length: 7 }, (_, i) => {
      const date = new Date(effective.getTime() + (w * 7 + i) * DAY_MS);
      const weekday = date.getUTCDay();
      // "Weekdays" = Monday to Friday, whichever day the week is displayed from.
      const scheduled = before ? weekday >= 1 && weekday <= 5 : true;
      const r = random();
      const status: SampleStatus = !scheduled
        ? 'notScheduled'
        : r < 0.78
          ? 'completed'
          : r < 0.9
            ? 'missed'
            : 'skipped';
      return { scheduled, status };
    });
    return { before, days };
  });
  return { effective, lastBefore: new Date(effective.getTime() - DAY_MS), weeks };
}

/** The bilingual mockup shows the week of Nowruz 1405 (Saturday 21 March 2026). */
export const BILINGUAL_WEEK_START = '2026-03-21';

export function bilingualWeek(): Date[] {
  return weekContaining(BILINGUAL_WEEK_START, 'saturday');
}

/** The CSS-fallback lattice of the hero: 6 weeks × 7 days of levels 0–3. */
export function latticeLevels(seed = 7): number[] {
  const random = seededRandom(seed);
  return Array.from({ length: 42 }, (_, i) => {
    const r = random() + (i / 42) * 0.35;
    return r > 1.05 ? 3 : r > 0.75 ? 2 : r > 0.45 ? 1 : 0;
  });
}
