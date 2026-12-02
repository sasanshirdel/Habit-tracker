/**
 * Insights produced by the real detectors (P6-03, ADR-0057) for the web tests: a Tehran account
 * (Solar Hijri, weeks from Saturday) on Wednesday 2026-03-18 with a habit completed every day, one
 * completed every day but Mondays, one completed on 5 of 28 days, and more open tasks due than
 * are usually completed — so every card shape the API can answer is rendered.
 */
import { addDays, closedWeeks, detectInsights, type AnalyticsInput } from '@habit/habit-engine';
import type { InsightsResponse } from '@habit/shared-types';

export const FIXTURE_TODAY = '2026-03-18';
const FIRST = '2025-12-20';
const LAST = '2026-03-13';

const ids = {
  steady: '0190e6d4-0000-7000-8000-000000000001',
  mondays: '0190e6d4-0000-7000-8000-000000000002',
  sparse: '0190e6d4-0000-7000-8000-000000000003',
};
export const FIXTURE_NAMES: Record<string, string> = {
  [ids.steady]: 'Morning walk',
  [ids.mondays]: 'Read 20 pages',
  [ids.sparse]: 'Stretch',
};

function dates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const isoWeekday = (d: string) => ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

function habit(id: string, startsOn: string, done: string[]): AnalyticsInput['habits'][number] {
  return {
    id,
    habitType: 'binary',
    startsOn,
    endsOn: null,
    archivedOn: null,
    versions: [
      {
        id: `${id}-v`,
        effectiveFrom: startsOn,
        effectiveTo: null,
        schedule: { kind: 'daily' },
        target: null,
        graceDays: 0,
        weekStart: 'saturday',
        calendar: 'solar_hijri',
      },
    ],
    pauses: [],
    records: done.map((localDate) => ({ localDate, value: 1, skipped: false })),
  };
}

export function fixtureInsights(): InsightsResponse {
  const base = { today: FIXTURE_TODAY, weekStart: 'saturday', calendar: 'solar_hijri' } as const;
  const tasks: AnalyticsInput['tasks'] = [
    ...closedWeeks(base, 6).map((w, i) => ({
      id: `t-done-${i}`,
      status: 'completed' as const,
      createdOn: '2026-01-03',
      dueDate: null,
      completedOn: addDays(w.start, 2),
      archivedOn: null,
    })),
    ...['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-19', '2026-03-21'].map((due, i) => ({
      id: `t-open-${i}`,
      status: 'todo' as const,
      createdOn: '2026-03-01',
      dueDate: due,
      completedOn: null,
      archivedOn: null,
    })),
  ];
  const insights = detectInsights({
    ...base,
    timeZone: 'Asia/Tehran',
    habits: [
      habit(ids.steady, FIRST, dates(FIRST, LAST)),
      habit(
        ids.mondays,
        FIRST,
        dates(FIRST, LAST).filter((d) => isoWeekday(d) !== 1),
      ),
      habit(ids.sparse, '2026-02-14', [
        '2026-02-14',
        '2026-02-17',
        '2026-02-23',
        '2026-03-04',
        '2026-03-12',
      ]),
    ],
    goals: [],
    tasks,
    focusSegments: [],
  });
  return {
    ...base,
    timeZone: 'Asia/Tehran',
    rulesVersion: 1,
    insights: insights.map((i) =>
      i.subject.kind === 'habit'
        ? { ...i, subject: { ...i.subject, name: FIXTURE_NAMES[i.subject.id!] ?? null } }
        : i,
    ),
  };
}
