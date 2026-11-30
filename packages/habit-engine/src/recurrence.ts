/**
 * Recurring tasks (backlog P4-05, ADR-0044): a pure engine over an RFC 5545 RRULE subset.
 *
 * Occurrences are local dates (integer day numbers, ADR-0029), so time zones and DST cannot move
 * them; "today" comes from the caller (`localDateAt` with the user's profile zone). The series
 * anchor (the task's due date, else its start date) is where counting starts: the first
 * occurrence is the first matching date on or after it, and `count` counts matching dates from
 * there. Months are Gregorian or Solar Hijri. A day a month lacks (the 31st in April, 30 Esfand in
 * a common year, 29 February outside leap years) is skipped, never clamped — the habit engine's
 * rule (ADR-0029) and RFC 5545's.
 */
import type { RecurrenceOrdinalWeekday, RecurrenceRule } from '@habit/shared-types';
import {
  dayToGregorian,
  ENGINE_DATE_MAX,
  formatLocalDate,
  gregorianMonthLength,
  gregorianToDay,
  isLocalDate,
  isoWeekdayOf,
  mod,
  parseLocalDate,
  type DayNumber,
} from './dates.js';
import { ScheduleInputError } from './errors.js';
import { dayToSolarHijri, solarHijriMonthLength, solarHijriToDay } from './solar-hijri.js';

/** Bounds the engine accepts (the shared-validation schema repeats them). */
export const RECURRENCE_ENGINE_LIMITS = {
  intervalMax: 365,
  countMax: 1000,
} as const;

const MAX_DAY = parseLocalDate(ENGINE_DATE_MAX);

interface CalendarOps {
  ymd(day: DayNumber): { year: number; month: number; day: number };
  toDay(year: number, month: number, day: number): DayNumber;
  monthLength(year: number, month: number): number;
}

const GREGORIAN: CalendarOps = {
  ymd: dayToGregorian,
  toDay: gregorianToDay,
  monthLength: gregorianMonthLength,
};
const SOLAR_HIJRI: CalendarOps = {
  ymd: dayToSolarHijri,
  toDay: solarHijriToDay,
  monthLength: solarHijriMonthLength,
};

const WEEK_START_ISO = { monday: 1, saturday: 6, sunday: 7 } as const;

function invalid(message: string): never {
  throw new ScheduleInputError('INVALID_RULE', message);
}

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Throws `ScheduleInputError('INVALID_RULE')` unless `rule` is inside the subset. Callers validate
 * with `@habit/shared-validation` first; this guard keeps the engine from looping on nonsense.
 */
export function assertRecurrenceRule(rule: RecurrenceRule): void {
  if (!isInt(rule.interval, 1, RECURRENCE_ENGINE_LIMITS.intervalMax)) invalid('interval');
  if (rule.count !== null && !isInt(rule.count, 1, RECURRENCE_ENGINE_LIMITS.countMax)) {
    invalid('count');
  }
  if (rule.until !== null && !isLocalDate(rule.until)) invalid('until');
  if (rule.count !== null && rule.until !== null) invalid('count and until');
  if (!(rule.weekStart in WEEK_START_ISO)) invalid('weekStart');
  if (rule.calendar !== 'gregorian' && rule.calendar !== 'solar_hijri') invalid('calendar');
  const days = (list: number[] | null) =>
    list !== null &&
    list.length > 0 &&
    list.every((d) => isInt(d, -31, 31) && d !== 0) &&
    new Set(list).size === list.length;
  const ordinals = (list: RecurrenceOrdinalWeekday[] | null) =>
    list !== null &&
    list.length > 0 &&
    list.every((o) => isInt(o.weekday, 1, 7) && isInt(o.ordinal, -5, 5) && o.ordinal !== 0);
  const daySelection = () => {
    const hasDays = rule.monthDays !== null;
    const hasOrdinals = rule.ordinalWeekdays !== null;
    if (hasDays === hasOrdinals) invalid('exactly one of monthDays and ordinalWeekdays');
    if (hasDays && !days(rule.monthDays)) invalid('monthDays');
    if (hasOrdinals && !ordinals(rule.ordinalWeekdays)) invalid('ordinalWeekdays');
  };
  switch (rule.frequency) {
    case 'daily':
      if (rule.weekdays || rule.monthDays || rule.ordinalWeekdays || rule.month !== null) {
        invalid('daily takes no day selection');
      }
      return;
    case 'weekly':
      if (
        rule.weekdays === null ||
        rule.weekdays.length === 0 ||
        !rule.weekdays.every((d) => isInt(d, 1, 7)) ||
        new Set(rule.weekdays).size !== rule.weekdays.length
      ) {
        invalid('weekdays');
      }
      if (rule.monthDays || rule.ordinalWeekdays || rule.month !== null) {
        invalid('weekly takes weekdays only');
      }
      return;
    case 'monthly':
      if (rule.weekdays || rule.month !== null) invalid('monthly takes no weekdays or month');
      daySelection();
      return;
    case 'yearly':
      if (rule.weekdays) invalid('yearly takes no weekdays');
      if (!isInt(rule.month, 1, 12)) invalid('month');
      daySelection();
      return;
    default:
      invalid('frequency');
  }
}

/** The days of one month that `rule`'s day selection picks, ascending. */
function daysInMonth(
  rule: RecurrenceRule,
  cal: CalendarOps,
  year: number,
  month: number,
): DayNumber[] {
  const length = cal.monthLength(year, month);
  const first = cal.toDay(year, month, 1);
  const picked = new Set<number>();
  for (const d of rule.monthDays ?? []) {
    const dom = d > 0 ? d : length + 1 + d;
    if (dom >= 1 && dom <= length) picked.add(dom);
  }
  for (const { weekday, ordinal } of rule.ordinalWeekdays ?? []) {
    let dom: number;
    if (ordinal > 0) {
      dom = 1 + mod(weekday - isoWeekdayOf(first), 7) + (ordinal - 1) * 7;
    } else {
      const last = first + length - 1;
      dom = length - mod(isoWeekdayOf(last) - weekday, 7) + (ordinal + 1) * 7;
    }
    if (dom >= 1 && dom <= length) picked.add(dom);
  }
  return [...picked].sort((a, b) => a - b).map((dom) => first + dom - 1);
}

/**
 * Every matching day of `rule` from `anchor` on, ascending and unbounded by `count`/`until` (the
 * caller applies them), ending at the engine window (2099-12-31).
 */
function* candidates(rule: RecurrenceRule, anchor: DayNumber): Generator<DayNumber> {
  const step = rule.interval;
  switch (rule.frequency) {
    case 'daily': {
      for (let day = anchor; day <= MAX_DAY; day += step) yield day;
      return;
    }
    case 'weekly': {
      const startIso = WEEK_START_ISO[rule.weekStart];
      const offsets = rule.weekdays!.map((w) => mod(w - startIso, 7)).sort((a, b) => a - b);
      const firstWeek = anchor - mod(isoWeekdayOf(anchor) - startIso, 7);
      for (let week = firstWeek; week <= MAX_DAY; week += 7 * step) {
        for (const offset of offsets) {
          const day = week + offset;
          if (day >= anchor && day <= MAX_DAY) yield day;
        }
      }
      return;
    }
    case 'monthly':
    case 'yearly': {
      const cal = rule.calendar === 'solar_hijri' ? SOLAR_HIJRI : GREGORIAN;
      const start = cal.ymd(anchor);
      const yearly = rule.frequency === 'yearly';
      // Months counted from the anchor's month (yearly: years from the anchor's year).
      let index = 0;
      for (;;) {
        let year: number;
        let month: number;
        if (yearly) {
          year = start.year + index * step;
          month = rule.month!;
        } else {
          const months = start.month - 1 + index * step;
          year = start.year + Math.floor(months / 12);
          month = (months % 12) + 1;
        }
        index += 1;
        if (cal.toDay(year, month, 1) > MAX_DAY) return;
        for (const day of daysInMonth(rule, cal, year, month)) {
          if (day >= anchor && day <= MAX_DAY) yield day;
        }
      }
    }
  }
}

/** One occurrence: its local date and 0-based position in the series. */
export interface RecurrenceOccurrence {
  date: string;
  index: number;
}

/** Occurrences of `rule` from `anchor`, honouring `count` and `until`. */
function* occurrences(rule: RecurrenceRule, anchor: string): Generator<RecurrenceOccurrence> {
  assertRecurrenceRule(rule);
  const anchorDay = parseLocalDate(anchor, 'anchor');
  const until = rule.until === null ? MAX_DAY : parseLocalDate(rule.until, 'until');
  let index = 0;
  for (const day of candidates(rule, anchorDay)) {
    if (day > until) return;
    if (rule.count !== null && index >= rule.count) return;
    yield { date: formatLocalDate(day), index };
    index += 1;
  }
}

/**
 * Up to `limit` occurrences of `rule` anchored on `anchor`, ascending; with `after`, only those
 * strictly after it.
 */
export function listRecurrences(
  rule: RecurrenceRule,
  anchor: string,
  options: { limit: number; after?: string },
): RecurrenceOccurrence[] {
  const out: RecurrenceOccurrence[] = [];
  if (options.limit <= 0) return out;
  const after = options.after === undefined ? -Infinity : parseLocalDate(options.after, 'after');
  for (const occurrence of occurrences(rule, anchor)) {
    if (parseLocalDate(occurrence.date) <= after) continue;
    out.push(occurrence);
    if (out.length >= options.limit) break;
  }
  return out;
}

/**
 * The occurrence a completed (or cancelled) occurrence on `current` hands over to: the first one
 * strictly after `current` and on or after `today` — occurrences already in the past when the task
 * is closed are skipped (they still count towards `count`). `null` = the series has ended.
 */
export function nextRecurrence(
  rule: RecurrenceRule,
  anchor: string,
  current: string,
  today?: string,
): RecurrenceOccurrence | null {
  const after = parseLocalDate(current, 'current');
  const notBefore = today === undefined ? -Infinity : parseLocalDate(today, 'today');
  for (const occurrence of occurrences(rule, anchor)) {
    const day = parseLocalDate(occurrence.date);
    if (day > after && day >= notBefore) return occurrence;
  }
  return null;
}

/** True when `date` is an occurrence of `rule` anchored on `anchor`. */
export function isRecurrence(rule: RecurrenceRule, anchor: string, date: string): boolean {
  const target = parseLocalDate(date, 'date');
  for (const occurrence of occurrences(rule, anchor)) {
    const day = parseLocalDate(occurrence.date);
    if (day === target) return true;
    if (day > target) return false;
  }
  return false;
}

// RFC 5545 text ---------------------------------------------------------------------------------

const DAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
const WKST_CODES = { monday: 'MO', saturday: 'SA', sunday: 'SU' } as const;

/**
 * `rule` as an RRULE value (`FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO`), for export to calendars.
 * `null` for Solar Hijri months, which RFC 5545 cannot express (daily and weekly rules do not
 * depend on the calendar, so they export either way).
 */
export function toRRule(rule: RecurrenceRule): string | null {
  assertRecurrenceRule(rule);
  if (
    rule.calendar === 'solar_hijri' &&
    (rule.frequency === 'monthly' || rule.frequency === 'yearly')
  ) {
    return null;
  }
  const parts = [`FREQ=${rule.frequency.toUpperCase()}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.month !== null) parts.push(`BYMONTH=${rule.month}`);
  if (rule.weekdays !== null) {
    parts.push(
      `BYDAY=${[...rule.weekdays]
        .sort()
        .map((d) => DAY_CODES[d - 1])
        .join(',')}`,
    );
  }
  if (rule.ordinalWeekdays !== null) {
    parts.push(
      `BYDAY=${rule.ordinalWeekdays.map((o) => `${o.ordinal}${DAY_CODES[o.weekday - 1]}`).join(',')}`,
    );
  }
  if (rule.monthDays !== null) parts.push(`BYMONTHDAY=${rule.monthDays.join(',')}`);
  if (rule.frequency === 'weekly' && rule.weekStart !== 'monday') {
    parts.push(`WKST=${WKST_CODES[rule.weekStart]}`);
  }
  if (rule.count !== null) parts.push(`COUNT=${rule.count}`);
  if (rule.until !== null) parts.push(`UNTIL=${rule.until.replaceAll('-', '')}`);
  return parts.join(';');
}

/**
 * Reads an RRULE value (optionally prefixed `RRULE:`) inside the subset into a rule (Gregorian).
 * Parts a rule leaves out default from `anchor` as RFC 5545 does: weekly → the anchor's weekday,
 * monthly → its day of month, yearly → its month and day. Anything outside the subset (BYSETPOS,
 * BYHOUR, BYYEARDAY, BYWEEKNO, a time-of-day UNTIL that is not a whole UTC day, …) is refused
 * with `ScheduleInputError('INVALID_RULE')`.
 */
export function parseRRule(text: string, anchor: string): RecurrenceRule {
  const anchorDay = parseLocalDate(anchor, 'anchor');
  const value = text.trim().replace(/^RRULE:/i, '');
  if (value.length === 0 || value.length > 500) invalid('empty or too long');
  const fields = new Map<string, string>();
  for (const part of value.split(';')) {
    const [key, raw, ...rest] = part.split('=');
    if (!key || raw === undefined || rest.length > 0) invalid(`malformed part ${part}`);
    const name = key.trim().toUpperCase();
    if (fields.has(name)) invalid(`repeated ${name}`);
    fields.set(name, raw.trim().toUpperCase());
  }
  const allowed = new Set([
    'FREQ',
    'INTERVAL',
    'BYDAY',
    'BYMONTHDAY',
    'BYMONTH',
    'WKST',
    'COUNT',
    'UNTIL',
  ]);
  for (const name of fields.keys()) if (!allowed.has(name)) invalid(`unsupported ${name}`);
  const freq = fields.get('FREQ')?.toLowerCase();
  if (freq !== 'daily' && freq !== 'weekly' && freq !== 'monthly' && freq !== 'yearly') {
    invalid('FREQ');
  }
  const int = (name: string, min: number, max: number): number | null => {
    const raw = fields.get(name);
    if (raw === undefined) return null;
    if (!/^\d+$/.test(raw)) invalid(name);
    const n = Number(raw);
    if (!isInt(n, min, max)) invalid(name);
    return n;
  };
  const interval = int('INTERVAL', 1, RECURRENCE_ENGINE_LIMITS.intervalMax) ?? 1;
  const count = int('COUNT', 1, RECURRENCE_ENGINE_LIMITS.countMax);
  let until: string | null = null;
  const rawUntil = fields.get('UNTIL');
  if (rawUntil !== undefined) {
    const match = /^(\d{4})(\d{2})(\d{2})(T\d{6}Z?)?$/.exec(rawUntil);
    if (!match) invalid('UNTIL');
    until = `${match[1]}-${match[2]}-${match[3]}`;
    if (!isLocalDate(until)) invalid('UNTIL');
  }
  const wkstRaw = fields.get('WKST');
  const weekStart: RecurrenceRule['weekStart'] =
    wkstRaw === undefined
      ? 'monday'
      : wkstRaw === 'MO'
        ? 'monday'
        : wkstRaw === 'SA'
          ? 'saturday'
          : wkstRaw === 'SU'
            ? 'sunday'
            : invalid('WKST (MO, SA or SU)');
  const byDay = fields
    .get('BYDAY')
    ?.split(',')
    .map((code) => {
      const match = /^([+-]?\d)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(code);
      if (!match) invalid(`BYDAY ${code}`);
      const weekday = DAY_CODES.indexOf(match[2] as (typeof DAY_CODES)[number]) + 1;
      return { weekday, ordinal: match[1] === undefined ? null : Number(match[1]) };
    });
  const byMonthDay = fields
    .get('BYMONTHDAY')
    ?.split(',')
    .map((raw) => {
      if (!/^[+-]?\d{1,2}$/.test(raw)) invalid('BYMONTHDAY');
      return Number(raw);
    });
  const byMonth = int('BYMONTH', 1, 12);
  const anchorDate = dayToGregorian(anchorDay);
  const base = {
    interval,
    weekStart,
    calendar: 'gregorian' as const,
    count,
    until,
  };
  let rule: RecurrenceRule;
  switch (freq) {
    case 'daily':
      if (byDay || byMonthDay || byMonth !== null) invalid('daily takes no BY parts');
      rule = {
        ...base,
        frequency: 'daily',
        weekdays: null,
        monthDays: null,
        ordinalWeekdays: null,
        month: null,
      };
      break;
    case 'weekly': {
      if (byMonthDay || byMonth !== null) invalid('weekly takes BYDAY only');
      if (byDay?.some((d) => d.ordinal !== null)) invalid('weekly BYDAY takes no ordinal');
      const weekdays = byDay ? byDay.map((d) => d.weekday) : [isoWeekdayOf(anchorDay)];
      rule = {
        ...base,
        frequency: 'weekly',
        weekdays,
        monthDays: null,
        ordinalWeekdays: null,
        month: null,
      };
      break;
    }
    case 'monthly':
    case 'yearly': {
      if (freq === 'monthly' && byMonth !== null) invalid('monthly takes no BYMONTH');
      if (byDay && byMonthDay) invalid('BYDAY and BYMONTHDAY together');
      if (byDay?.some((d) => d.ordinal === null)) invalid('BYDAY needs an ordinal (2MO, -1FR)');
      const ordinalWeekdays = byDay
        ? byDay.map((d) => ({ weekday: d.weekday, ordinal: d.ordinal! }))
        : null;
      const monthDays = byDay ? null : (byMonthDay ?? [anchorDate.day]);
      rule = {
        ...base,
        frequency: freq,
        weekdays: null,
        monthDays,
        ordinalWeekdays,
        month: freq === 'yearly' ? (byMonth ?? anchorDate.month) : null,
      };
      break;
    }
  }
  assertRecurrenceRule(rule);
  return rule;
}
