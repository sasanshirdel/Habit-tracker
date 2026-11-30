import { describe, expect, it } from 'vitest';
import { ScheduleInputError } from './errors.js';
import { isLocalTime, reminderInstant, zonedInstant } from './reminders.js';

describe('zonedInstant', () => {
  it('converts a wall time with the zone offset of that date', () => {
    expect(zonedInstant('2026-12-01', '09:00', 'Asia/Tehran')).toBe('2026-12-01T05:30:00.000Z');
    expect(zonedInstant('2026-07-01', '09:00', 'America/New_York')).toBe(
      '2026-07-01T13:00:00.000Z',
    );
    expect(zonedInstant('2026-12-01', '09:00', 'America/New_York')).toBe(
      '2026-12-01T14:00:00.000Z',
    );
    expect(zonedInstant('2026-12-01', '09:00', 'UTC')).toBe('2026-12-01T09:00:00.000Z');
  });

  it('moves a skipped wall time forward by the gap (DST start)', () => {
    // New York 2027-03-14: 02:00 → 03:00.
    expect(zonedInstant('2027-03-14', '02:30', 'America/New_York')).toBe(
      '2027-03-14T07:30:00.000Z',
    );
    // Lord Howe has a 30-minute shift: 2027-10-03 02:00 → 02:30.
    expect(zonedInstant('2027-10-03', '02:15', 'Australia/Lord_Howe')).toBe(
      '2027-10-02T15:45:00.000Z',
    );
  });

  it('takes the earlier instant of a repeated wall time (DST end)', () => {
    // New York 2027-11-07: 02:00 → 01:00, so 01:30 happens twice.
    expect(zonedInstant('2027-11-07', '01:30', 'America/New_York')).toBe(
      '2027-11-07T05:30:00.000Z',
    );
    // Auckland 2027-04-04: 03:00 → 02:00.
    expect(zonedInstant('2027-04-04', '02:30', 'Pacific/Auckland')).toBe(
      '2027-04-03T13:30:00.000Z',
    );
  });

  it('refuses unreal input', () => {
    expect(() => zonedInstant('2026-02-30', '09:00', 'UTC')).toThrow(ScheduleInputError);
    expect(() => zonedInstant('2026-12-01', '24:00', 'UTC')).toThrow(ScheduleInputError);
    expect(() => zonedInstant('2026-12-01', '09:00', 'Mars/Base')).toThrow(ScheduleInputError);
  });
});

describe('reminderInstant', () => {
  it('counts before_due reminders from the due date in the user zone', () => {
    expect(
      reminderInstant(
        { kind: 'before_due', daysBefore: 1, time: '20:00' },
        '2026-12-10',
        'Asia/Tehran',
      ),
    ).toBe('2026-12-09T16:30:00.000Z');
    expect(
      reminderInstant({ kind: 'before_due', daysBefore: 0, time: '08:00' }, null, 'UTC'),
    ).toBeNull();
  });

  it('places on_date reminders on their own date', () => {
    expect(
      reminderInstant(
        { kind: 'on_date', date: '2026-12-24', time: '18:30' },
        null,
        'Europe/London',
      ),
    ).toBe('2026-12-24T18:30:00.000Z');
  });

  it('isLocalTime', () => {
    expect(isLocalTime('00:00')).toBe(true);
    expect(isLocalTime('23:59')).toBe(true);
    expect(isLocalTime('7:00')).toBe(false);
    expect(isLocalTime('12:60')).toBe(false);
  });
});
