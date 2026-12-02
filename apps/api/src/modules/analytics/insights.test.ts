import { describe, expect, expectTypeOf, it } from 'vitest';
import type { InsightsResponse } from '@habit/shared-types';
import type { z } from 'zod';
import { insightsSchema } from './insights.schemas.js';

// Backlog P6-03 (ADR-0057): the response schema of `GET /insights` mirrors the shared type and
// accepts every shape the detectors produce.
describe('insights contract (P6-03, ADR-0057)', () => {
  it('the response schema mirrors InsightsResponse', () => {
    expectTypeOf<z.output<typeof insightsSchema>>().toExtend<InsightsResponse>();
    const habitId = '0190e6d4-0000-7000-8000-000000000001';
    const sample: InsightsResponse = {
      today: '2026-03-18',
      timeZone: 'Asia/Tehran',
      weekStart: 'saturday',
      calendar: 'solar_hijri',
      rulesVersion: 1,
      insights: [
        {
          id: `v1:missed_weekday:habit:${habitId}:2025-12-20..2026-03-13`,
          key: `missed_weekday:habit:${habitId}`,
          type: 'missed_weekday',
          subject: { kind: 'habit', id: habitId, name: 'Walk' },
          metricId: 'habits.weekday_completion',
          confidence: 'high',
          range: { from: '2025-12-20', to: '2026-03-13' },
          evidence: {
            range: { from: '2025-12-20', to: '2026-03-13' },
            sampleSize: 12,
            periodsWithData: 12,
            values: { weekday: 1, completed: 0, missed: 12, judged: 12, share: 0 },
            comparison: {
              range: { from: '2025-12-20', to: '2026-03-13' },
              sampleSize: 72,
              periodsWithData: 12,
              values: { completed: 72, missed: 0, judged: 72, share: 1 },
            },
          },
          description: {
            key: 'insights.types.missed_weekday.description',
            params: { weekday: 1, completedCount: 0, judgedCount: 12, share: 0, otherShare: 1 },
          },
          action: {
            key: 'insights.types.missed_weekday.action',
            params: { weekday: 1 },
            target: 'habit',
          },
          successMeasure: {
            key: 'insights.types.missed_weekday.success',
            params: { weekday: 1, targetShare: 0.5, weeks: 4 },
          },
        },
        {
          id: 'v1:task_overload:tasks:-:2026-03-18..2026-03-24',
          key: 'task_overload:tasks:-',
          type: 'task_overload',
          subject: { kind: 'tasks', id: null, name: null },
          metricId: 'tasks.overdue',
          confidence: 'medium',
          range: { from: '2026-03-18', to: '2026-03-24' },
          evidence: {
            range: { from: '2026-03-18', to: '2026-03-24' },
            sampleSize: 7,
            periodsWithData: 0,
            values: { overdue: 3, dueSoon: 4, open: 7, horizonDays: 7 },
            comparison: null,
          },
          description: { key: 'insights.types.task_overload.description', params: {} },
          action: { key: 'insights.types.task_overload.action', params: {}, target: 'tasks' },
          successMeasure: { key: 'insights.types.task_overload.success', params: {} },
        },
      ],
    };
    expect(insightsSchema.parse(sample)).toEqual(sample);
    // Messages carry numbers only: a text parameter is refused.
    const text = structuredClone(sample) as unknown as {
      insights: { description: { params: Record<string, unknown> } }[];
    };
    text.insights[0]!.description.params.name = 'Walk';
    expect(insightsSchema.safeParse(text).success).toBe(false);
  });
});
