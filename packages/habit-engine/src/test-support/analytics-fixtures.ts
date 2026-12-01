/**
 * Loader of the golden datasets of the metric registry (`fixtures/analytics/*.json`, P6-01,
 * ADR-0055). A case is one user's data in a compact form (habits as in the metrics fixtures,
 * instants as ISO strings) and, per period, the values worked out by hand from the definitions in
 * `docs/metrics.md` §7.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnalyticsMetricId, AnalyticsValue, HabitScheduleRule } from '@habit/shared-types';
import type {
  AnalyticsGoalInput,
  AnalyticsHabitInput,
  AnalyticsInput,
  AnalyticsTaskInput,
  MetricPeriod,
} from '../analytics.js';
import type { FocusAnalyticsSegment } from '../focus-analytics.js';
import type { StatusVersionInput } from '../status.js';

type Raw = Record<string, unknown>;

export interface AnalyticsFixtureCase {
  file: string;
  name: string;
  input: AnalyticsInput;
  expect: { period: MetricPeriod; values: Partial<Record<AnalyticsMetricId, AnalyticsValue>> }[];
}

const DIR = join(import.meta.dirname, 'fixtures', 'analytics');

function habitOf(raw: Raw): AnalyticsHabitInput {
  const versions = (raw.versions as Raw[]).map((v, i): StatusVersionInput => ({
    id: (v.id as string | undefined) ?? `v${i + 1}`,
    effectiveFrom: v.effectiveFrom as string,
    effectiveTo: (v.effectiveTo as string | null | undefined) ?? null,
    schedule: v.schedule as HabitScheduleRule,
    target: (v.target as StatusVersionInput['target'] | undefined) ?? null,
    graceDays: (v.graceDays as number | undefined) ?? 0,
    weekStart: (v.weekStart as StatusVersionInput['weekStart'] | undefined) ?? 'monday',
    calendar: (v.calendar as StatusVersionInput['calendar'] | undefined) ?? 'gregorian',
  }));
  return {
    id: raw.id as string,
    habitType: raw.habitType as AnalyticsHabitInput['habitType'],
    startsOn: raw.startsOn as string,
    endsOn: (raw.endsOn as string | null | undefined) ?? null,
    archivedOn: (raw.archivedOn as string | null | undefined) ?? null,
    versions,
    pauses: (raw.pauses as AnalyticsHabitInput['pauses'] | undefined) ?? [],
    records: ((raw.records as [string, number | 'skip'][] | undefined) ?? []).map(
      ([localDate, value]) =>
        value === 'skip'
          ? { localDate, value: null, skipped: true }
          : { localDate, value, skipped: false },
    ),
  };
}

function goalOf(raw: Raw): AnalyticsGoalInput {
  return {
    ...(raw as unknown as AnalyticsGoalInput),
    completedOn: (raw.completedOn as string | null | undefined) ?? null,
    archivedOn: (raw.archivedOn as string | null | undefined) ?? null,
  };
}

function taskOf(raw: Raw): AnalyticsTaskInput {
  return {
    ...(raw as unknown as AnalyticsTaskInput),
    completedOn: (raw.completedOn as string | null | undefined) ?? null,
    archivedOn: (raw.archivedOn as string | null | undefined) ?? null,
  };
}

function segmentOf(raw: Raw): FocusAnalyticsSegment {
  return {
    id: raw.id as string,
    kind: raw.kind as FocusAnalyticsSegment['kind'],
    status: raw.status as FocusAnalyticsSegment['status'],
    startedAt: Date.parse(raw.startedAt as string),
    endedAt: Date.parse(raw.endedAt as string),
    plannedMinutes: raw.plannedMinutes as number,
    actualSeconds: raw.actualSeconds as number,
    taskId: null,
    goalId: null,
  };
}

/** Every case of every dataset, in file order. */
export function loadAnalyticsFixtures(): AnalyticsFixtureCase[] {
  const out: AnalyticsFixtureCase[] = [];
  for (const file of readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const data = JSON.parse(readFileSync(join(DIR, file), 'utf8')) as { cases: Raw[] };
    for (const c of data.cases) {
      const input = c.input as Raw;
      out.push({
        file,
        name: c.name as string,
        input: {
          today: input.today as string,
          timeZone: input.timeZone as string,
          weekStart: input.weekStart as AnalyticsInput['weekStart'],
          calendar: input.calendar as AnalyticsInput['calendar'],
          habits: (input.habits as Raw[]).map(habitOf),
          goals: (input.goals as Raw[]).map(goalOf),
          tasks: (input.tasks as Raw[]).map(taskOf),
          focusSegments: (input.focusSegments as Raw[]).map(segmentOf),
        },
        expect: (c.expect as Raw[]).map((e) => ({
          period: {
            granularity: e.granularity as MetricPeriod['granularity'],
            start: e.start as string,
            end: e.end as string,
          },
          values: e.values as AnalyticsFixtureCase['expect'][number]['values'],
        })),
      });
    }
  }
  return out;
}
