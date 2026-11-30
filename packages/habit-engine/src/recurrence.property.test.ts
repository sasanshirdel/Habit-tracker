/**
 * Property tests of the recurrence engine (ADR-0044): seeded random rules — every frequency,
 * interval, week start, both calendars, day lists with negatives, ordinal weekdays, count/until —
 * checked against a brute-force oracle that tests each day on its own, plus invariants of
 * `nextRecurrence` and the RRULE round trip. No fast-check: the in-repo seeded generator
 * (ADR-0029); a failure names its seed.
 */
import type { RecurrenceRule } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import {
  dayToGregorian,
  formatLocalDate,
  gregorianMonthLength,
  isoWeekdayOf,
  mod,
  parseLocalDate,
} from './dates.js';
import { listRecurrences, nextRecurrence, parseRRule, toRRule } from './recurrence.js';
import { dayToSolarHijri, solarHijriMonthLength } from './solar-hijri.js';
import { Gen } from './test-support/random.js';
import { localDateAt } from './time-zone.js';

const RUNS = 300;

function forEachSeed(fn: (gen: Gen) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    try {
      fn(new Gen(seed));
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function randomRule(gen: Gen): RecurrenceRule {
  const frequency = gen.pick(['daily', 'weekly', 'monthly', 'yearly'] as const);
  const rule: RecurrenceRule = {
    frequency,
    interval: gen.bool(0.5) ? 1 : gen.int(2, frequency === 'daily' ? 40 : 5),
    weekdays: null,
    monthDays: null,
    ordinalWeekdays: null,
    month: null,
    weekStart: gen.weekStart(),
    calendar: gen.calendar(),
    count: null,
    until: null,
  };
  if (frequency === 'weekly') rule.weekdays = gen.subset([1, 2, 3, 4, 5, 6, 7]);
  if (frequency === 'monthly' || frequency === 'yearly') {
    if (frequency === 'yearly') rule.month = gen.int(1, 12);
    if (gen.bool()) {
      const pool = [1, 2, 15, 28, 29, 30, 31, -1, -2, -7, -31];
      rule.monthDays = gen.subset(pool).slice(0, gen.int(1, 3));
    } else {
      const n = gen.int(1, 2);
      const seen = new Set<string>();
      rule.ordinalWeekdays = [];
      for (let i = 0; i < n; i += 1) {
        const o = { weekday: gen.int(1, 7), ordinal: gen.pick([1, 2, 3, 4, 5, -1, -2, -5]) };
        const key = `${o.weekday}/${o.ordinal}`;
        if (!seen.has(key)) rule.ordinalWeekdays.push(o);
        seen.add(key);
      }
    }
  }
  const end = gen.int(0, 2);
  if (end === 1) rule.count = gen.int(1, 30);
  return rule;
}

/** Does `day` match `rule` anchored on `anchor`? Decided day by day, without the engine. */
function matches(rule: RecurrenceRule, anchor: number, day: number): boolean {
  if (day < anchor) return false;
  const solar = rule.calendar === 'solar_hijri';
  const ymd = (d: number) => (solar ? dayToSolarHijri(d) : dayToGregorian(d));
  const len = (y: number, m: number) =>
    solar ? solarHijriMonthLength(y, m) : gregorianMonthLength(y, m);
  const selected = () => {
    const { year, month, day: dom } = ymd(day);
    const length = len(year, month);
    if (rule.monthDays)
      return rule.monthDays.some((d) => (d > 0 ? d === dom : length + 1 + d === dom));
    return rule.ordinalWeekdays!.some(
      (o) =>
        o.weekday === isoWeekdayOf(day) &&
        (o.ordinal > 0
          ? Math.ceil(dom / 7) === o.ordinal
          : Math.ceil((length - dom + 1) / 7) === -o.ordinal),
    );
  };
  switch (rule.frequency) {
    case 'daily':
      return (day - anchor) % rule.interval === 0;
    case 'weekly': {
      const startIso = { monday: 1, saturday: 6, sunday: 7 }[rule.weekStart];
      const weekOf = (d: number) => d - mod(isoWeekdayOf(d) - startIso, 7);
      const weeks = (weekOf(day) - weekOf(anchor)) / 7;
      return rule.weekdays!.includes(isoWeekdayOf(day)) && weeks % rule.interval === 0;
    }
    case 'monthly': {
      const a = ymd(anchor);
      const b = ymd(day);
      const months = (b.year - a.year) * 12 + (b.month - a.month);
      return months % rule.interval === 0 && selected();
    }
    case 'yearly': {
      const a = ymd(anchor);
      const b = ymd(day);
      return b.month === rule.month && (b.year - a.year) % rule.interval === 0 && selected();
    }
  }
}

describe('recurrence engine properties', () => {
  it('lists exactly the days the oracle accepts, in order, within count/until', () => {
    forEachSeed((gen) => {
      const rule = randomRule(gen);
      const anchorDate = gen.dateNear('2026-12-01', -4000, 4000);
      const anchor = parseLocalDate(anchorDate);
      if (gen.bool(0.3) && rule.count === null) rule.until = gen.dateNear(anchorDate, 0, 900);
      const horizon = Math.min(anchor + 1100, parseLocalDate('2099-12-31'));
      const expected: string[] = [];
      const until = rule.until === null ? Infinity : parseLocalDate(rule.until);
      for (let day = anchor; day <= horizon; day += 1) {
        if (day > until) break;
        if (rule.count !== null && expected.length >= rule.count) break;
        if (matches(rule, anchor, day)) expected.push(formatLocalDate(day));
      }
      const actual = listRecurrences(rule, anchorDate, { limit: expected.length + 1 })
        .map((o) => o.date)
        .filter((d) => parseLocalDate(d) <= horizon);
      expect(actual).toEqual(expected);
    });
  });

  it('nextRecurrence hands each occurrence to the following one, never before today', () => {
    forEachSeed((gen) => {
      const rule = randomRule(gen);
      const anchorDate = gen.dateNear('2026-12-01', -400, 400);
      const list = listRecurrences(rule, anchorDate, { limit: 12 });
      for (let i = 0; i + 1 < list.length; i += 1) {
        expect(nextRecurrence(rule, anchorDate, list[i]!.date)).toEqual(list[i + 1]);
      }
      if (list.length > 0 && list.length < 12) {
        expect(nextRecurrence(rule, anchorDate, list[list.length - 1]!.date)).toBeNull();
      }
      const current = list[0]?.date;
      if (current === undefined) return;
      const today = gen.dateNear(current, -10, 200);
      const next = nextRecurrence(rule, anchorDate, current, today);
      if (next !== null) {
        expect(next.date > current && next.date >= today).toBe(true);
        // Nothing between current and next qualifies.
        const between = listRecurrences(rule, anchorDate, { limit: 400, after: current }).filter(
          (o) => o.date < next.date,
        );
        expect(between.every((o) => o.date < today)).toBe(true);
      }
    });
  });

  it('occurrence dates do not depend on the time zone "today" is read in', () => {
    forEachSeed((gen) => {
      const rule = randomRule(gen);
      const anchorDate = gen.dateNear('2026-12-01', -30, 30);
      const instant = Date.UTC(
        2027,
        gen.int(0, 11),
        gen.int(1, 28),
        gen.int(0, 23),
        gen.int(0, 59),
      );
      for (const zone of [
        'Pacific/Kiritimati',
        'Asia/Tehran',
        'America/New_York',
        'Pacific/Pago_Pago',
      ]) {
        const today = localDateAt(instant, zone);
        const next = nextRecurrence(rule, anchorDate, anchorDate, today);
        // Same "today" ⇒ same answer; the answer is always a listed occurrence.
        if (next !== null) {
          const listed = listRecurrences(rule, anchorDate, { limit: next.index + 1 });
          expect(listed[next.index]).toEqual(next);
        }
      }
    });
  });

  it('Gregorian rules survive the RRULE round trip', () => {
    forEachSeed((gen) => {
      const rule = { ...randomRule(gen), calendar: 'gregorian' as const };
      const text = toRRule(rule);
      expect(text).not.toBeNull();
      const parsed = parseRRule(text!, '2026-12-01');
      const norm = (r: RecurrenceRule) => ({
        ...r,
        weekStart: r.frequency === 'weekly' ? r.weekStart : 'monday',
        weekdays: r.weekdays === null ? null : [...r.weekdays].sort(),
      });
      expect(norm(parsed)).toEqual(norm(rule));
    });
  });
});
