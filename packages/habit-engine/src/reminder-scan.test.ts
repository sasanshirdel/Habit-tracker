import { describe, expect, it } from 'vitest';
import {
  REMINDER_SCAN_POLICY,
  dailyReminderSlots,
  focusPlannedEnd,
  goalReminderSlots,
  inReminderWindow,
  localTimeToMinutes,
  minutesToLocalTime,
  reminderDedupeKey,
} from './reminders.js';

const at = (iso: string) => Date.parse(iso);

describe('inReminderWindow', () => {
  const now = at('2026-12-04T10:00:00Z');
  it('includes now and the last 30 minutes, excludes the future and older instants', () => {
    expect(inReminderWindow('2026-12-04T10:00:00Z', now)).toBe(true);
    expect(inReminderWindow('2026-12-04T09:30:01Z', now)).toBe(true);
    expect(inReminderWindow('2026-12-04T09:30:00Z', now)).toBe(false);
    expect(inReminderWindow('2026-12-04T10:00:01Z', now)).toBe(false);
    expect(inReminderWindow(now - 5 * 60_000, now, 4)).toBe(false);
    expect(inReminderWindow('not a date', now)).toBe(false);
  });
  it('uses a 30-minute grace window by default', () => {
    expect(REMINDER_SCAN_POLICY.graceMinutes).toBe(30);
  });
});

describe('dailyReminderSlots', () => {
  it('Asia/Tehran (+03:30): 07:30 local fires from 04:00Z for 30 minutes', () => {
    expect(dailyReminderSlots(['07:30'], 'Asia/Tehran', at('2026-12-04T04:02:00Z'))).toEqual([
      { date: '2026-12-04', time: '07:30', at: '2026-12-04T04:00:00.000Z' },
    ]);
    expect(dailyReminderSlots(['07:30'], 'Asia/Tehran', at('2026-12-04T03:59:00Z'))).toEqual([]);
    expect(dailyReminderSlots(['07:30'], 'Asia/Tehran', at('2026-12-04T04:31:00Z'))).toEqual([]);
  });

  it('UTC: several times, only the ones in the window', () => {
    const slots = dailyReminderSlots(
      ['08:00', '08:20', '21:00'],
      'UTC',
      at('2026-12-04T08:25:00Z'),
    );
    expect(slots.map((s) => s.time)).toEqual(['08:00', '08:20']);
  });

  it('a late-evening time belongs to yesterday once local midnight passed', () => {
    // 23:50 UTC on the 3rd, read at 00:05 UTC on the 4th.
    expect(dailyReminderSlots(['23:50'], 'UTC', at('2026-12-04T00:05:00Z'))).toEqual([
      { date: '2026-12-03', time: '23:50', at: '2026-12-03T23:50:00.000Z' },
    ]);
  });

  it('America/New_York across DST start: a skipped wall time fires after the gap', () => {
    // 2027-03-14: 02:00 EST → 03:00 EDT; 02:30 does not exist and fires at 03:30 EDT (07:30Z).
    expect(dailyReminderSlots(['02:30'], 'America/New_York', at('2027-03-14T07:32:00Z'))).toEqual([
      { date: '2027-03-14', time: '02:30', at: '2027-03-14T07:30:00.000Z' },
    ]);
    // 09:00 is EDT that day (13:00Z) and EST the day before (14:00Z).
    expect(
      dailyReminderSlots(['09:00'], 'America/New_York', at('2027-03-14T13:01:00Z'))[0]!.at,
    ).toBe('2027-03-14T13:00:00.000Z');
    expect(
      dailyReminderSlots(['09:00'], 'America/New_York', at('2027-03-13T14:01:00Z'))[0]!.at,
    ).toBe('2027-03-13T14:00:00.000Z');
  });

  it('America/New_York across DST end: a repeated wall time fires once, at its first occurrence', () => {
    // 2027-11-07: 02:00 EDT → 01:00 EST; 01:30 happens at 05:30Z and 06:30Z.
    const first = dailyReminderSlots(['01:30'], 'America/New_York', at('2027-11-07T05:35:00Z'));
    expect(first).toEqual([{ date: '2027-11-07', time: '01:30', at: '2027-11-07T05:30:00.000Z' }]);
    // An hour later (the second 01:30) nothing new fires: the first instant is out of the window.
    expect(dailyReminderSlots(['01:30'], 'America/New_York', at('2027-11-07T06:35:00Z'))).toEqual(
      [],
    );
  });
});

describe('goalReminderSlots', () => {
  it('fires 7 days and 1 day before the target date at the reminder time', () => {
    const tehran = goalReminderSlots(
      '2026-12-11',
      '09:00',
      'Asia/Tehran',
      at('2026-12-04T05:35:00Z'),
    );
    expect(tehran).toEqual([
      {
        daysBefore: 7,
        slot: { date: '2026-12-04', time: '09:00', at: '2026-12-04T05:30:00.000Z' },
      },
    ]);
    const nyc = goalReminderSlots(
      '2026-12-05',
      '09:00',
      'America/New_York',
      at('2026-12-04T14:10:00Z'),
    );
    expect(nyc.map((s) => s.daysBefore)).toEqual([1]);
    expect(goalReminderSlots('2026-12-20', '09:00', 'UTC', at('2026-12-04T09:10:00Z'))).toEqual([]);
  });
});

describe('dedupe keys and helpers', () => {
  it('are deterministic and short', () => {
    const id = '0193a0b2-7c3d-7e4f-8a9b-0c1d2e3f4a5b';
    expect(reminderDedupeKey.habit(id, '2026-12-04', '07:30')).toBe(`habit:${id}:2026-12-04:07:30`);
    expect(reminderDedupeKey.task(id, '2026-12-04', '09:00')).toBe(`task:${id}:2026-12-04:09:00`);
    expect(reminderDedupeKey.goal(id, '2026-12-11', 7)).toBe(`goal:${id}:2026-12-11:7d`);
    expect(reminderDedupeKey.focus(id)).toBe(`focus:${id}:end`);
    expect(reminderDedupeKey.inactivity('2026-12-04')).toBe('inactivity:2026-12-04');
    expect(reminderDedupeKey.habit(id, '2026-12-04', '07:30').length).toBeLessThanOrEqual(200);
  });
  it('converts times and focus ends', () => {
    expect(localTimeToMinutes('07:30')).toBe(450);
    expect(minutesToLocalTime(450)).toBe('07:30');
    expect(minutesToLocalTime(0)).toBe('00:00');
    expect(() => localTimeToMinutes('7:30')).toThrow();
    expect(focusPlannedEnd(1_000, 60_000, 25)).toBe(1_000 + 60_000 + 25 * 60_000);
  });
});
