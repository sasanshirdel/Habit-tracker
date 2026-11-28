import { describe, expect, it } from 'vitest';
import {
  HEAT_WEEKS,
  SAMPLE_WEEK,
  bilingualWeek,
  latticeLevels,
  sampleHeatGrid,
  sampleScheduleChange,
  seededRandom,
  weekContaining,
  weekStartFor,
  weekdayNames,
} from './sample-data';

describe('landing sample data (deterministic)', () => {
  it('seededRandom repeats for a seed and stays in [0, 1)', () => {
    const a = seededRandom(42);
    const b = seededRandom(42);
    for (let i = 0; i < 50; i++) {
      const value = a();
      expect(value).toBe(b());
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('the weekly record has seven days per habit and plausible progress', () => {
    for (const habit of SAMPLE_WEEK) {
      expect(habit.days).toHaveLength(7);
      if (habit.progress) expect(habit.progress.done).toBeLessThanOrEqual(habit.progress.target);
    }
  });

  it('the heat grid is 12 weeks × 7 levels between 0 and 4, the same on every render', () => {
    const grid = sampleHeatGrid();
    expect(grid).toHaveLength(HEAT_WEEKS);
    for (const week of grid) {
      expect(week).toHaveLength(7);
      for (const level of week) expect(level >= 0 && level <= 4).toBe(true);
    }
    expect(sampleHeatGrid()).toEqual(grid);
    expect(latticeLevels()).toHaveLength(42);
  });

  it('weeks start on Monday in English and Saturday in Persian', () => {
    expect(weekStartFor('en')).toBe('monday');
    expect(weekStartFor('fa')).toBe('saturday');
    expect(weekContaining('2026-10-14', 'monday')[0]?.toISOString().slice(0, 10)).toBe(
      '2026-10-12',
    );
    expect(weekContaining('2026-10-14', 'saturday')[0]?.toISOString().slice(0, 10)).toBe(
      '2026-10-10',
    );
    expect(weekdayNames('en', 'monday')[0]).toBe('Mon');
    expect(weekdayNames('fa', 'saturday')[0]).toBe('شنبه');
  });

  it('the schedule change starts on the first day of a week and keeps weekends off before it', () => {
    const { effective, lastBefore, weeks } = sampleScheduleChange('monday');
    expect(effective.getUTCDay()).toBe(1);
    expect(effective.getTime() - lastBefore.getTime()).toBe(86_400_000);
    expect(weeks).toHaveLength(4);
    const before = weeks.filter((w) => w.before);
    for (const week of before) {
      expect(week.days.filter((d) => d.scheduled)).toHaveLength(5);
      expect(week.days[5]?.status).toBe('notScheduled');
    }
    for (const week of weeks.filter((w) => !w.before)) {
      expect(week.days.every((d) => d.scheduled)).toBe(true);
    }
  });

  it('the bilingual week is the week of Nowruz 1405', () => {
    const week = bilingualWeek();
    expect(week[0]?.toISOString().slice(0, 10)).toBe('2026-03-21');
    const persian = new Intl.DateTimeFormat('en-u-ca-persian', {
      day: 'numeric',
      month: 'numeric',
      timeZone: 'UTC',
    });
    expect(persian.format(week[0])).toBe('1/1');
  });
});
