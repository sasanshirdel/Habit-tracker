import { describe, expect, it } from 'vitest';
import { TODAY, habitRow, week } from '@/components/habits/test-fixtures';
import {
  dayHeader,
  formatDuration,
  longDate,
  normalizeDigits,
  parseAmount,
  parseDuration,
  weekRangeLabel,
} from './format';
import { applyOptimistic, applyResult, restoreCell, toggleChange } from './optimistic';

// Backlog P3-07: display helpers and optimistic check-ins of the weekly matrix.
describe('format', () => {
  it('reads Persian and Arabic-Indic digits and decimal separators', () => {
    expect(normalizeDigits('۱۲٫۵')).toBe('12.5');
    expect(normalizeDigits('٣,٥')).toBe('3.5');
    expect(parseAmount('۸')).toBe(8);
    expect(parseAmount('-1')).toBeNull();
    expect(parseAmount('1e3')).toBeNull();
  });

  it('parses durations as h:mm or minutes and formats them with the locale’s digits', () => {
    expect(parseDuration('1:30')).toBe(5400);
    expect(parseDuration('۰:۴۵')).toBe(2700);
    expect(parseDuration('45')).toBe(2700);
    expect(parseDuration('1:75')).toBeNull();
    expect(parseDuration('abc')).toBeNull();
    expect(formatDuration(3900, 'en')).toBe('1:05');
    expect(formatDuration(3900, 'fa')).toBe('۱:۰۵');
  });

  it('labels days in the user’s calendar: Solar Hijri with Persian digits', () => {
    expect(dayHeader('2026-11-28', 'fa', 'solar_hijri').day).toBe('۷');
    expect(dayHeader('2026-11-28', 'en', 'gregorian')).toEqual({ weekday: 'Sat', day: '28' });
    expect(weekRangeLabel('2026-11-22', '2026-11-28', 'fa', 'solar_hijri')).toContain('آذر');
    expect(longDate('2026-11-28', 'fa', 'solar_hijri')).toBe('شنبه ۷ آذر ۱۴۰۵');
    expect(longDate('2026-11-23', 'en', 'gregorian')).toBe('Monday, November 23, 2026');
  });
});

describe('optimistic check-ins', () => {
  it('predicts, applies the answer and rolls back one cell only', () => {
    const read = habitRow('Read');
    const walk = habitRow('Walk');
    const before = week([read, walk]);
    const change = toggleChange(read, read.days[5]!);
    expect(change).toEqual({ habitId: read.habit.id, date: TODAY, action: 'set', value: 1 });
    const predicted = applyOptimistic(before, change);
    expect(predicted.habits[0]!.days[5]!.status).toBe('completed');
    expect(predicted.habits[1]).toBe(walk); // other rows keep their identity (memoised rows)

    const answered = applyResult(predicted, read.habit.id, {
      replayed: false,
      checkIn: {} as never,
      occurrence: { version: 3 } as never,
      day: { ...predicted.habits[0]!.days[5]!, status: 'completed' },
      period: null,
    });
    expect(answered.habits[0]!.recordVersions[5]).toBe(3);
    const rolledBack = restoreCell(predicted, before, read.habit.id, TODAY);
    expect(rolledBack.habits[0]!.days[5]).toEqual(read.days[5]);
  });

  it('an amount below an "at least" target stays Due today and is Missed for a closed past day', () => {
    const water = habitRow('Water', 'numeric', { target: { comparison: 'at_least', value: 8 } });
    const w = week([water]);
    const today = applyOptimistic(w, {
      habitId: water.habit.id,
      date: TODAY,
      action: 'set',
      value: 4,
    });
    expect(today.habits[0]!.days[5]).toMatchObject({
      status: 'due',
      progress: { partial: true, percent: 50 },
    });
    const past = applyOptimistic(w, {
      habitId: water.habit.id,
      date: '2026-11-24',
      action: 'set',
      value: 4,
    });
    expect(past.habits[0]!.days[1]!.status).toBe('missed');
    const skipped = applyOptimistic(w, {
      habitId: water.habit.id,
      date: '2026-11-24',
      action: 'skip',
    });
    expect(skipped.habits[0]!.days[1]).toMatchObject({
      status: 'skipped',
      record: { skipped: true },
    });
  });
});
