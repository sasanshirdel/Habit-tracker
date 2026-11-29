import type { RecurrenceRule } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { ScheduleInputError } from './errors.js';
import {
  isRecurrence,
  listRecurrences,
  nextRecurrence,
  parseRRule,
  toRRule,
} from './recurrence.js';

const base: RecurrenceRule = {
  frequency: 'daily',
  interval: 1,
  weekdays: null,
  monthDays: null,
  ordinalWeekdays: null,
  month: null,
  weekStart: 'monday',
  calendar: 'gregorian',
  count: null,
  until: null,
};
const rule = (patch: Partial<RecurrenceRule>): RecurrenceRule => ({ ...base, ...patch });
const dates = (r: RecurrenceRule, anchor: string, limit = 6, after?: string) =>
  listRecurrences(r, anchor, after === undefined ? { limit } : { limit, after }).map((o) => o.date);

describe('listRecurrences', () => {
  it('daily with an interval', () => {
    expect(dates(rule({ interval: 3 }), '2026-12-30', 4)).toEqual([
      '2026-12-30',
      '2027-01-02',
      '2027-01-05',
      '2027-01-08',
    ]);
  });

  it('weekly on weekdays (Mon–Fri) from a Saturday anchor starts on Monday', () => {
    // 2026-12-05 is a Saturday.
    expect(
      dates(rule({ frequency: 'weekly', weekdays: [1, 2, 3, 4, 5] }), '2026-12-05', 6),
    ).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14']);
  });

  it('every other week counts weeks from the week start (RFC 5545 WKST)', () => {
    const r = rule({ frequency: 'weekly', interval: 2, weekdays: [6, 1] });
    // Anchor Sunday 2026-12-06. Monday weeks: anchor week = Mon 11-30..Sun 12-06 → Sat 12-05 is
    // before the anchor; next counted week is 12-14..12-20.
    expect(dates({ ...r, weekStart: 'monday' }, '2026-12-06', 4)).toEqual([
      '2026-12-14',
      '2026-12-19',
      '2026-12-28',
      '2027-01-02',
    ]);
    // Saturday weeks: anchor week = Sat 12-05..Fri 12-11 → Mon 12-07, then Sat 12-19, Mon 12-21.
    expect(dates({ ...r, weekStart: 'saturday' }, '2026-12-06', 4)).toEqual([
      '2026-12-07',
      '2026-12-19',
      '2026-12-21',
      '2027-01-02',
    ]);
  });

  it('monthly on the 31st skips short months (no clamping)', () => {
    expect(dates(rule({ frequency: 'monthly', monthDays: [31] }), '2027-01-31', 4)).toEqual([
      '2027-01-31',
      '2027-03-31',
      '2027-05-31',
      '2027-07-31',
    ]);
  });

  it('monthly on the last day (-1) and the 1st', () => {
    expect(dates(rule({ frequency: 'monthly', monthDays: [-1, 1] }), '2028-01-31', 4)).toEqual([
      '2028-01-31',
      '2028-02-01',
      '2028-02-29',
      '2028-03-01',
    ]);
  });

  it('monthly on the 2nd Monday and the last Friday', () => {
    const r = rule({
      frequency: 'monthly',
      ordinalWeekdays: [
        { weekday: 1, ordinal: 2 },
        { weekday: 5, ordinal: -1 },
      ],
    });
    expect(dates(r, '2026-12-01', 4)).toEqual([
      '2026-12-14',
      '2026-12-25',
      '2027-01-11',
      '2027-01-29',
    ]);
  });

  it('a 5th weekday only in months that have one', () => {
    const r = rule({ frequency: 'monthly', ordinalWeekdays: [{ weekday: 4, ordinal: 5 }] });
    expect(dates(r, '2026-12-01', 3)).toEqual(['2026-12-31', '2027-04-29', '2027-07-29']);
  });

  it('yearly on 29 February only in leap years', () => {
    const r = rule({ frequency: 'yearly', month: 2, monthDays: [29] });
    expect(dates(r, '2027-01-01', 3)).toEqual(['2028-02-29', '2032-02-29', '2036-02-29']);
  });

  it('Solar Hijri monthly on the 1st (Farvardin 1 = Nowruz) and 30 Esfand only in leap years', () => {
    const r = rule({ frequency: 'monthly', calendar: 'solar_hijri', monthDays: [1], interval: 12 });
    // 1 Farvardin 1406 = 2027-03-21, 1407 = 2028-03-20.
    expect(dates(r, '2027-03-21', 2)).toEqual(['2027-03-21', '2028-03-20']);
    const esfand30 = rule({
      frequency: 'yearly',
      calendar: 'solar_hijri',
      month: 12,
      monthDays: [30],
    });
    // 1408 is a leap year: 30 Esfand 1408 = 2030-03-20.
    expect(dates(esfand30, '2026-12-01', 1)).toEqual(['2030-03-20']);
  });

  it('count counts from the anchor; until is inclusive', () => {
    expect(dates(rule({ count: 3 }), '2026-12-01', 10)).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
    ]);
    expect(dates(rule({ until: '2026-12-02' }), '2026-12-01', 10)).toEqual([
      '2026-12-01',
      '2026-12-02',
    ]);
  });

  it('after skips occurrences up to and including it; ends at the engine window', () => {
    expect(dates(rule({}), '2026-12-01', 2, '2026-12-05')).toEqual(['2026-12-06', '2026-12-07']);
    expect(
      dates(rule({ frequency: 'yearly', month: 12, monthDays: [31] }), '2098-01-01', 5),
    ).toEqual(['2098-12-31', '2099-12-31']);
  });
});

describe('nextRecurrence', () => {
  const weekly = rule({ frequency: 'weekly', weekdays: [1, 4] });

  it('hands over to the following occurrence with its index', () => {
    expect(nextRecurrence(weekly, '2026-12-07', '2026-12-07')).toEqual({
      date: '2026-12-10',
      index: 1,
    });
  });

  it('skips occurrences already past "today" but keeps counting them', () => {
    expect(nextRecurrence(weekly, '2026-12-07', '2026-12-07', '2026-12-22')).toEqual({
      date: '2026-12-24',
      index: 5,
    });
  });

  it('answers null once count or until is exhausted', () => {
    expect(nextRecurrence({ ...weekly, count: 2 }, '2026-12-07', '2026-12-10')).toBeNull();
    expect(
      nextRecurrence({ ...weekly, until: '2026-12-13' }, '2026-12-07', '2026-12-10'),
    ).toBeNull();
  });

  it('works from a moved occurrence date that is not itself an occurrence', () => {
    expect(nextRecurrence(weekly, '2026-12-07', '2026-12-08')?.date).toBe('2026-12-10');
    expect(isRecurrence(weekly, '2026-12-07', '2026-12-08')).toBe(false);
    expect(isRecurrence(weekly, '2026-12-07', '2026-12-10')).toBe(true);
  });
});

describe('assertRecurrenceRule', () => {
  it.each<[string, Partial<RecurrenceRule>]>([
    ['interval 0', { interval: 0 }],
    ['count and until', { count: 2, until: '2027-01-01' }],
    ['weekly without weekdays', { frequency: 'weekly' }],
    ['weekly duplicate weekdays', { frequency: 'weekly', weekdays: [1, 1] }],
    [
      'monthly with both selections',
      { frequency: 'monthly', monthDays: [1], ordinalWeekdays: [{ weekday: 1, ordinal: 1 }] },
    ],
    ['monthly day 0', { frequency: 'monthly', monthDays: [0] }],
    ['ordinal 6', { frequency: 'monthly', ordinalWeekdays: [{ weekday: 1, ordinal: 6 }] }],
    ['yearly without month', { frequency: 'yearly', monthDays: [1] }],
    ['daily with weekdays', { weekdays: [1] }],
  ])('refuses %s', (_name, patch) => {
    expect(() => listRecurrences(rule(patch), '2026-12-01', { limit: 1 })).toThrow(
      ScheduleInputError,
    );
  });
});

describe('RRULE text', () => {
  it('exports the subset', () => {
    expect(
      toRRule(
        rule({
          frequency: 'weekly',
          interval: 2,
          weekdays: [3, 1],
          weekStart: 'saturday',
          count: 5,
        }),
      ),
    ).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SA;COUNT=5');
    expect(
      toRRule(
        rule({
          frequency: 'monthly',
          ordinalWeekdays: [{ weekday: 5, ordinal: -1 }],
          until: '2027-06-30',
        }),
      ),
    ).toBe('FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20270630');
    expect(toRRule(rule({ frequency: 'yearly', month: 3, monthDays: [21] }))).toBe(
      'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=21',
    );
    expect(
      toRRule(rule({ frequency: 'monthly', calendar: 'solar_hijri', monthDays: [1] })),
    ).toBeNull();
    expect(toRRule(rule({ calendar: 'solar_hijri' }))).toBe('FREQ=DAILY');
  });

  it('parses the subset with RFC defaults from the anchor', () => {
    expect(parseRRule('RRULE:FREQ=WEEKLY', '2026-12-09')).toMatchObject({
      frequency: 'weekly',
      weekdays: [3],
    });
    expect(parseRRule('FREQ=MONTHLY', '2026-12-09')).toMatchObject({ monthDays: [9] });
    expect(parseRRule('FREQ=YEARLY', '2026-12-09')).toMatchObject({ month: 12, monthDays: [9] });
    expect(
      parseRRule('freq=monthly;byday=2MO,-1FR;until=20271231T235959Z', '2026-12-09'),
    ).toMatchObject({
      ordinalWeekdays: [
        { weekday: 1, ordinal: 2 },
        { weekday: 5, ordinal: -1 },
      ],
      until: '2027-12-31',
    });
  });

  it.each([
    'FREQ=HOURLY',
    'FREQ=MONTHLY;BYSETPOS=1',
    'FREQ=WEEKLY;BYDAY=2MO',
    'FREQ=MONTHLY;BYDAY=MO',
    'FREQ=DAILY;COUNT=2;COUNT=3',
    'FREQ=DAILY;COUNT=1;UNTIL=20270101',
    'FREQ=WEEKLY;WKST=TU',
    'FREQ=MONTHLY;BYMONTHDAY=32',
    '',
  ])('refuses %j', (text) => {
    expect(() => parseRRule(text, '2026-12-09')).toThrow(ScheduleInputError);
  });
});
