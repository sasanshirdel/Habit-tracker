/**
 * Loader of the golden metrics datasets in `fixtures/metrics/*.json` (P3-05, ADR-0034). A dataset
 * is a list of cases, each a habit (with defaults for the boring fields), its records, a "today"
 * (or an instant and a time zone) and the expected metrics, which were worked out by hand from the
 * definitions in `docs/metrics.md` — the test compares the engine's answer with them.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HabitScheduleRule, HabitTarget, HabitType } from '@habit/shared-types';
import type { CalendarSystem, WeekStart } from '@habit/localization';
import { formatLocalDate, parseLocalDate } from '../dates.js';
import type { MetricsInput, MetricsResult } from '../metrics.js';
import type { StatusRecordInput, StatusVersionInput } from '../status.js';
import { localDateAt } from '../time-zone.js';

interface FixtureVersion {
  id?: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  schedule: HabitScheduleRule;
  target?: HabitTarget | null;
  graceDays?: number;
  weekStart?: WeekStart;
  calendar?: CalendarSystem;
}

interface FixtureInput {
  habitType: HabitType;
  startsOn: string;
  endsOn?: string | null;
  archivedOn?: string | null;
  versions: FixtureVersion[];
  pauses?: { startsOn: string; endsOn: string | null }[];
  records?: [string, number | 'skip'][];
  recordRanges?: { from: string; to: string; value: number }[];
  today?: string;
  now?: string;
  timeZone?: string;
  range: { from: string; to: string };
  weekStart?: WeekStart;
  calendar?: CalendarSystem;
  historyMaxDays?: number;
}

export interface MetricsFixtureCase {
  file: string;
  name: string;
  input: MetricsInput;
  expected: Partial<MetricsResult>;
}

const DIR = join(import.meta.dirname, 'fixtures', 'metrics');

function toInput(raw: FixtureInput): MetricsInput {
  const records: StatusRecordInput[] = (raw.records ?? []).map(([localDate, value]) =>
    value === 'skip'
      ? { localDate, value: null, skipped: true }
      : { localDate, value, skipped: false },
  );
  for (const r of raw.recordRanges ?? []) {
    for (let d = parseLocalDate(r.from); d <= parseLocalDate(r.to); d += 1) {
      records.push({ localDate: formatLocalDate(d), value: r.value, skipped: false });
    }
  }
  const versions: StatusVersionInput[] = raw.versions.map((v, i) => ({
    id: v.id ?? `v${i + 1}`,
    effectiveFrom: v.effectiveFrom,
    effectiveTo: v.effectiveTo ?? null,
    schedule: v.schedule,
    target: v.target ?? null,
    graceDays: v.graceDays ?? 0,
    weekStart: v.weekStart ?? 'monday',
    calendar: v.calendar ?? 'gregorian',
  }));
  let today = raw.today;
  if (today === undefined) {
    if (raw.now === undefined || raw.timeZone === undefined) {
      throw new Error('a fixture needs today, or now and timeZone');
    }
    today = localDateAt(raw.now, raw.timeZone);
  }
  return {
    habitType: raw.habitType,
    startsOn: raw.startsOn,
    endsOn: raw.endsOn ?? null,
    archivedOn: raw.archivedOn ?? null,
    versions,
    pauses: raw.pauses ?? [],
    records,
    today,
    range: raw.range,
    weekStart: raw.weekStart ?? 'monday',
    calendar: raw.calendar ?? 'gregorian',
    ...(raw.historyMaxDays === undefined ? {} : { historyMaxDays: raw.historyMaxDays }),
  };
}

/** Every case of every dataset, in file order. */
export function loadMetricsFixtures(): MetricsFixtureCase[] {
  const out: MetricsFixtureCase[] = [];
  for (const file of readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const data = JSON.parse(readFileSync(join(DIR, file), 'utf8')) as {
      cases: { name: string; input: FixtureInput; expected: Partial<MetricsResult> }[];
    };
    for (const c of data.cases) {
      out.push({ file, name: c.name, input: toInput(c.input), expected: c.expected });
    }
  }
  return out;
}
