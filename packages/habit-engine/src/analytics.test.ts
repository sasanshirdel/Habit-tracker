import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_METRIC_IDS,
  type AnalyticsMetricId,
  type AnalyticsValue,
} from '@habit/shared-types';
import {
  AnalyticsInputError,
  computeAnalytics,
  METRIC_REGISTRY,
  metricLabelKey,
  metricPeriods,
  type AnalyticsInput,
} from './analytics.js';
import { computeMetrics, completionSeries, streaksAsOf } from './metrics.js';
import { loadAnalyticsFixtures } from './test-support/analytics-fixtures.js';
import { loadMetricsFixtures } from './test-support/metrics-fixtures.js';

const cases = loadAnalyticsFixtures();

/** Deep equality with ratios compared to 12 decimals (floating-point sums). */
function expectValue(actual: AnalyticsValue, expected: AnalyticsValue, path: string): void {
  if (typeof expected === 'number') {
    expect(typeof actual, path).toBe('number');
    expect(actual as number, path).toBeCloseTo(expected, 12);
  } else if (expected === null) {
    expect(actual, path).toBeNull();
  } else {
    expect(actual, path).toBeTypeOf('object');
    expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      expectValue((actual as Record<string, AnalyticsValue>)[key]!, value, `${path}.${key}`);
    }
  }
}

describe('metric registry', () => {
  it('lists every shared metric id once, in order, with a definition', () => {
    expect(METRIC_REGISTRY.map((m) => m.id)).toEqual([...ANALYTICS_METRIC_IDS]);
    for (const m of METRIC_REGISTRY) {
      expect(m.family).toBe(m.id.split('.')[0]);
      expect(m.definition.length).toBeGreaterThan(40);
      expect(m.version).toBeGreaterThanOrEqual(1);
      expect(m.granularities.length).toBeGreaterThan(0);
      expect(m.labelKey).toBe(metricLabelKey(m.id));
    }
    expect(metricLabelKey('habits.completion_rate')).toBe(
      'analytics.metrics.habits.completionRate',
    );
  });

  it('has a golden expectation for every metric (each definition is tested)', () => {
    const tested = new Set<string>();
    for (const c of cases)
      for (const e of c.expect) for (const id of Object.keys(e.values)) tested.add(id);
    expect([...tested].sort()).toEqual([...ANALYTICS_METRIC_IDS].sort());
  });
});

describe('golden datasets', () => {
  for (const c of cases) {
    describe(`${c.file}: ${c.name}`, () => {
      for (const e of c.expect) {
        it(`${e.period.granularity} ${e.period.start}..${e.period.end}`, () => {
          const ids = Object.keys(e.values) as AnalyticsMetricId[];
          const result = computeAnalytics(c.input, ids, [e.period]);
          for (const r of result) {
            expectValue(r.periods[0]!.value, e.values[r.id]!, r.id);
          }
        });
      }
      it('is deterministic: shuffled inputs give identical values', () => {
        const rev: AnalyticsInput = {
          ...c.input,
          habits: [...c.input.habits].reverse(),
          goals: [...c.input.goals].reverse(),
          tasks: [...c.input.tasks].reverse(),
          focusSegments: [...c.input.focusSegments].reverse(),
        };
        const periods = c.expect.map((e) => e.period).filter((p) => p.granularity !== 'day');
        const ids = ANALYTICS_METRIC_IDS.filter((id) =>
          METRIC_REGISTRY.find((m) => m.id === id)!.granularities.includes('week'),
        );
        const a = computeAnalytics(c.input, ids, periods);
        const b = computeAnalytics(rev, ids, periods);
        expect(JSON.stringify(b)).toBe(JSON.stringify(a));
      });
    });
  }
});

describe('metricPeriods', () => {
  it('splits a range into whole weeks from the week start', () => {
    const opts = { calendar: 'gregorian' as const };
    expect(
      metricPeriods('week', '2026-01-17', '2026-01-19', { ...opts, weekStart: 'monday' }),
    ).toEqual([
      { granularity: 'week', start: '2026-01-12', end: '2026-01-18' },
      { granularity: 'week', start: '2026-01-19', end: '2026-01-25' },
    ]);
    expect(
      metricPeriods('week', '2026-01-17', '2026-01-19', { ...opts, weekStart: 'saturday' }),
    ).toEqual([{ granularity: 'week', start: '2026-01-17', end: '2026-01-23' }]);
    expect(
      metricPeriods('week', '2026-01-17', '2026-01-19', { ...opts, weekStart: 'sunday' }),
    ).toEqual([
      { granularity: 'week', start: '2026-01-11', end: '2026-01-17' },
      { granularity: 'week', start: '2026-01-18', end: '2026-01-24' },
    ]);
  });

  it('uses Solar Hijri months for Solar Hijri users (Dey and Bahman 1404)', () => {
    expect(
      metricPeriods('month', '2026-01-10', '2026-01-25', {
        weekStart: 'saturday',
        calendar: 'solar_hijri',
      }),
    ).toEqual([
      { granularity: 'month', start: '2025-12-22', end: '2026-01-20' },
      { granularity: 'month', start: '2026-01-21', end: '2026-02-19' },
    ]);
    expect(
      metricPeriods('month', '2026-02-27', '2026-03-01', {
        weekStart: 'monday',
        calendar: 'gregorian',
      }),
    ).toEqual([
      { granularity: 'month', start: '2026-02-01', end: '2026-02-28' },
      { granularity: 'month', start: '2026-03-01', end: '2026-03-31' },
    ]);
  });

  it('gives one period per day and refuses bad ranges', () => {
    const opts = { weekStart: 'monday' as const, calendar: 'gregorian' as const };
    expect(metricPeriods('day', '2026-01-01', '2026-01-03', opts)).toHaveLength(3);
    expect(() => metricPeriods('day', '2026-01-03', '2026-01-01', opts)).toThrow(
      AnalyticsInputError,
    );
    expect(() => metricPeriods('day', '2020-01-01', '2026-01-01', opts)).toThrow(
      AnalyticsInputError,
    );
  });
});

describe('computeAnalytics input checks', () => {
  const input = cases[0]!.input;
  const week = { granularity: 'week' as const, start: '2026-01-05', end: '2026-01-11' };
  it('refuses a period after today, a granularity a metric lacks, an unknown id', () => {
    expect(() =>
      computeAnalytics(
        input,
        ['habits.active'],
        [{ granularity: 'day', start: '2026-02-01', end: '2026-02-01' }],
      ),
    ).toThrow(AnalyticsInputError);
    expect(() =>
      computeAnalytics(
        input,
        ['habits.heatmap'],
        [{ granularity: 'day', start: '2026-01-05', end: '2026-01-05' }],
      ),
    ).toThrow(AnalyticsInputError);
    expect(() => computeAnalytics(input, ['nope' as AnalyticsMetricId], [week])).toThrow(
      AnalyticsInputError,
    );
    expect(() =>
      computeAnalytics({ ...input, timeZone: 'Mars/Base' }, ['habits.active'], [week]),
    ).toThrow(AnalyticsInputError);
  });
});

describe('docs/metrics.md §7', () => {
  it('documents every registry metric with exactly its definition', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const doc = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'docs', 'metrics.md'),
      'utf8',
    );
    const section = doc.slice(doc.indexOf('## 7. Metric registry'));
    for (const m of METRIC_REGISTRY) {
      const line = `- **\`${m.id}\`** (${m.unit}; ${m.granularities.join(', ')}; v${m.version}) — ${m.definition}`;
      expect(section, m.id).toContain(line);
    }
    const documented = [...section.matchAll(/^- \*\*`([a-z]+\.[a-z_]+)`\*\*/gm)].map((x) => x[1]);
    expect(documented).toEqual(METRIC_REGISTRY.map((m) => m.id));
  });
});

describe('registry series reuse computeMetrics (every P3-05 golden case)', () => {
  for (const c of loadMetricsFixtures()) {
    it(`${c.file}: ${c.name}`, () => {
      const metrics = computeMetrics(c.input);
      const strip = (b: { partial: boolean }[]) => b.map(({ partial: _p, ...rest }) => rest);
      const to = c.input.range.to < c.input.today ? c.input.range.to : c.input.today;
      if (c.input.range.from <= to) {
        expect(strip(completionSeries(c.input, 'week'))).toEqual(
          strip(metrics.weekly.filter((b) => b.start <= to)),
        );
        expect(strip(completionSeries(c.input, 'month'))).toEqual(
          strip(metrics.monthly.filter((b) => b.start <= to)),
        );
        const days = completionSeries(c.input, 'day');
        const sum = (k: 'completed' | 'missed' | 'skipped' | 'open') =>
          days.reduce((s, d) => s + d[k], 0);
        expect({
          completed: sum('completed'),
          missed: sum('missed'),
          skipped: sum('skipped'),
          open: sum('open'),
        }).toEqual({
          completed: metrics.completion.completed,
          missed: metrics.completion.missed,
          skipped: metrics.completion.skipped,
          open: metrics.completion.open,
        });
      }
      expect(streaksAsOf(c.input, [c.input.today])).toEqual([
        { current: metrics.currentStreak.length, longest: metrics.longestStreak.length },
      ]);
    });
  }
});
