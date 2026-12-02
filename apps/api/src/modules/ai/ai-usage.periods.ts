import { addDays, localDateAt, periodContaining, zonedInstant } from '@habit/habit-engine';

export type AiCalendar = 'gregorian' | 'solar_hijri';

/** One quota period as local dates plus the instant it ends (local midnight after `end`). */
export interface AiQuotaPeriod {
  readonly start: string;
  readonly end: string;
  readonly resetsAt: string;
}

export interface AiUsagePeriods {
  readonly timeZone: string;
  readonly calendar: AiCalendar;
  readonly today: string;
  readonly day: AiQuotaPeriod;
  /** The month of the user's calendar (Gregorian or Solar Hijri) containing today. */
  readonly month: AiQuotaPeriod;
  /** First day of the UTC month (`YYYY-MM-01`): the global budget's period. */
  readonly budgetMonth: string;
}

/**
 * Quota periods of a user at `now` (backlog P7-02, ADR-0062 §3): the local day and the month of
 * the user's calendar in their IANA time zone, each ending at the local midnight after its last
 * day (a DST-safe instant — `zonedInstant` moves a skipped midnight forward). The global budget
 * uses the UTC month: it is the operator's money, not the user's calendar.
 */
export function aiUsagePeriods(now: Date, timeZone: string, calendar: AiCalendar): AiUsagePeriods {
  const today = localDateAt(now, timeZone);
  const month = periodContaining(today, 'month', { weekStart: 'monday', calendar });
  const endOf = (end: string) => zonedInstant(addDays(end, 1), '00:00', timeZone);
  return {
    timeZone,
    calendar,
    today,
    day: { start: today, end: today, resetsAt: endOf(today) },
    month: { start: month.start, end: month.end, resetsAt: endOf(month.end) },
    budgetMonth: `${now.toISOString().slice(0, 7)}-01`,
  };
}

/** Whole seconds from `now` until `instant` (at least 1, for `Retry-After`). */
export function secondsUntil(now: Date, instant: string): number {
  return Math.max(1, Math.ceil((Date.parse(instant) - now.getTime()) / 1000));
}

/** Start of the UTC month after `budgetMonth` (`YYYY-MM-01`) as an ISO instant. */
export function nextUtcMonth(budgetMonth: string): string {
  const [y, m] = budgetMonth.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString();
}
