/**
 * Wellbeing check-ins (backlog P5-05, ADR-0053): optional, off-by-default mood, energy and stress
 * records (PRD §3.6). Sensitive personal data: the feature works only after an explicit opt-in,
 * nothing here is a medical measure, and the values never reach logs, analytics or admin views.
 */

export const WELLBEING_LIMITS = {
  /** Every metric is a 1..5 scale. */
  scaleMin: 1,
  scaleMax: 5,
  noteMaxLength: 500,
  /** Most records a user can keep for one local date. */
  recordsPerDayMax: 20,
  /** Longest `from`..`to` span of a list or summary read, in days. */
  rangeMaxDays: 366,
  /** Default span of a list or summary read (the last 30 days to today). */
  rangeDefaultDays: 30,
  /** How far ahead of the server clock `recordedAt` may be (clock skew), in seconds. */
  futureSkewSeconds: 300,
} as const;

export const WELLBEING_METRICS = ['mood', 'energy', 'stress'] as const;
export type WellbeingMetric = (typeof WELLBEING_METRICS)[number];

/** `GET/PUT /wellbeing/settings`: whether the user opted in, and when they last consented. */
export interface WellbeingSettings {
  /** False until the user opts in (no row = never opted in). */
  enabled: boolean;
  /** When the user last gave consent (UTC); kept after opting out, `null` if never. */
  consentedAt: string | null;
  /** How many records the user keeps (also while disabled, so the data can be deleted). */
  recordCount: number;
}

/** One check-in. At least one of the three metrics is set. */
export interface MoodRecord {
  id: string;
  /** When the check-in is about (UTC). */
  recordedAt: string;
  /** Local date of `recordedAt` in the profile time zone when it was written. */
  localDate: string;
  mood: number | null;
  energy: number | null;
  stress: number | null;
  /** Optional short note, ≤ 500 characters. */
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `GET /wellbeing/records?from&to`: newest first. */
export interface MoodRecordList {
  from: string;
  to: string;
  data: MoodRecord[];
}

/** One day of the summary: the average of each metric over that day's records (`null` = none). */
export interface WellbeingSummaryDay {
  date: string;
  count: number;
  mood: number | null;
  energy: number | null;
  stress: number | null;
}

/** `GET /wellbeing/summary?from&to`: days with records only, oldest first. */
export interface WellbeingSummary {
  from: string;
  to: string;
  days: WellbeingSummaryDay[];
}
