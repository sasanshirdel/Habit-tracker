import { describe, expect, it } from 'vitest';
import type {
  Insight,
  RecommendationActor,
  RecommendationFeedback,
  RecommendationStatus,
} from '@habit/shared-types';
import {
  RECOMMENDATION_ACTORS,
  RECOMMENDATION_LIMITS,
  RECOMMENDATION_STATUSES,
} from '@habit/shared-types';
import {
  allowedTransitions,
  OPEN_RECOMMENDATION_STATUSES,
  planRecommendationSync,
  RECOMMENDATION_STAMPS,
  RECOMMENDATION_TRANSITIONS,
  transitionRecommendation,
  type RecommendationSyncRow,
} from './recommendations.js';

// Backlog P6-04 (ADR-0058): the recommendation state machine and the sync plan.

/** The documented table (ADR-0058 §2): from → to → actors that may make the move. */
const EXPECTED: Record<
  RecommendationStatus,
  Partial<Record<RecommendationStatus, RecommendationActor[]>>
> = {
  detected: { presented: ['system'], archived: ['user', 'system'] },
  presented: { accepted: ['user'], rejected: ['user'], archived: ['user'] },
  accepted: { experimenting: ['user'], archived: ['user'] },
  rejected: { archived: ['user', 'system'] },
  // P6-05 (ADR-0059): the experiment's evaluation (system) and its cancellation (system → accepted).
  experimenting: { evaluated: ['user', 'system'], accepted: ['system'], archived: ['user'] },
  evaluated: { archived: ['user'] },
  archived: {},
};

const FEEDBACK: RecommendationFeedback = { reason: 'not_relevant', note: null };

/** The extra input a valid move needs (feedback for `rejected`, an outcome for `evaluated`). */
const extras = (to: RecommendationStatus) => ({
  ...(to === 'rejected' ? { feedback: FEEDBACK } : {}),
  ...(to === 'evaluated' ? { outcome: 'helped' as const } : {}),
});

describe('recommendation state machine (P6-04, ADR-0058)', () => {
  it('the table is exactly the documented one', () => {
    const actual = Object.fromEntries(
      RECOMMENDATION_STATUSES.map((from) => [
        from,
        Object.fromEntries(RECOMMENDATION_TRANSITIONS[from].map((e) => [e.to, [...e.actors]])),
      ]),
    );
    expect(actual).toEqual(EXPECTED);
    expect(Object.keys(RECOMMENDATION_TRANSITIONS).sort()).toEqual(
      [...RECOMMENDATION_STATUSES].sort(),
    );
  });

  // Every from × to × actor: allowed exactly when the table says so; otherwise a typed error.
  for (const from of RECOMMENDATION_STATUSES) {
    for (const to of RECOMMENDATION_STATUSES) {
      for (const actor of RECOMMENDATION_ACTORS) {
        const allowed = EXPECTED[from][to]?.includes(actor) ?? false;
        it(`${from} → ${to} by ${actor}: ${allowed ? 'allowed' : 'refused'}`, () => {
          const result = transitionRecommendation(from, { to, actor, ...extras(to) });
          if (allowed) {
            expect(result).toMatchObject({ ok: true, from, to, stamp: RECOMMENDATION_STAMPS[to] });
            return;
          }
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error.code).toBe(
            EXPECTED[from][to] ? 'actor_not_allowed' : 'invalid_transition',
          );
          expect(result.error).toMatchObject({ from, to });
          expect(result.error.allowed).toEqual(allowedTransitions(from, actor));
          expect(result.error.allowed).not.toContain(to);
        });
      }
    }
  }

  it('no move stays in place, none leaves archived, nothing returns to detected', () => {
    for (const from of RECOMMENDATION_STATUSES) {
      expect(allowedTransitions(from)).not.toContain(from);
      expect(allowedTransitions(from)).not.toContain('detected');
    }
    expect(allowedTransitions('archived')).toEqual([]);
    for (const from of OPEN_RECOMMENDATION_STATUSES) {
      expect(allowedTransitions(from, 'user')).toContain('archived');
    }
  });

  it('the user never presents; the system never accepts or rejects a recommendation itself', () => {
    expect(allowedTransitions('detected', 'user')).toEqual(['archived']);
    for (const from of RECOMMENDATION_STATUSES) {
      const system = allowedTransitions(from, 'system');
      if (from === 'experimenting') {
        // Only an experiment ends this state for the system: evaluated, or back when cancelled.
        expect(system.sort()).toEqual(['accepted', 'evaluated']);
        continue;
      }
      expect(system.every((to) => to === 'presented' || to === 'archived')).toBe(true);
    }
  });

  it('nothing but an experiment moves back to accepted (P6-05)', () => {
    for (const from of RECOMMENDATION_STATUSES) {
      const back = RECOMMENDATION_TRANSITIONS[from].filter((e) => e.to === 'accepted');
      if (from === 'presented') expect(back.map((e) => [...e.actors])).toEqual([['user']]);
      else if (from === 'experimenting')
        expect(back.map((e) => [...e.actors])).toEqual([['system']]);
      else expect(back).toEqual([]);
    }
  });

  it('rejecting needs feedback; feedback only with a rejection or a user archive', () => {
    expect(transitionRecommendation('presented', { to: 'rejected', actor: 'user' })).toMatchObject({
      ok: false,
      error: { code: 'feedback_required' },
    });
    expect(
      transitionRecommendation('presented', {
        to: 'rejected',
        actor: 'user',
        feedback: { reason: 'other', note: 'Not now' },
      }),
    ).toMatchObject({ ok: true, feedback: { reason: 'other', note: 'Not now' } });
    expect(
      transitionRecommendation('presented', { to: 'archived', actor: 'user', feedback: FEEDBACK }),
    ).toMatchObject({ ok: true, feedback: FEEDBACK });
    expect(transitionRecommendation('presented', { to: 'archived', actor: 'user' })).toMatchObject({
      ok: true,
      feedback: undefined,
    });
    expect(
      transitionRecommendation('presented', { to: 'accepted', actor: 'user', feedback: FEEDBACK }),
    ).toMatchObject({ ok: false, error: { code: 'feedback_not_allowed' } });
    expect(
      transitionRecommendation('rejected', { to: 'archived', actor: 'system', feedback: FEEDBACK }),
    ).toMatchObject({ ok: false, error: { code: 'feedback_not_allowed' } });
  });

  it('evaluating needs an outcome; an outcome only with evaluated', () => {
    expect(
      transitionRecommendation('experimenting', { to: 'evaluated', actor: 'user' }),
    ).toMatchObject({ ok: false, error: { code: 'outcome_required' } });
    expect(
      transitionRecommendation('experimenting', {
        to: 'evaluated',
        actor: 'user',
        outcome: 'no_change',
      }),
    ).toMatchObject({ ok: true, outcome: 'no_change', stamp: 'evaluatedAt' });
    expect(
      transitionRecommendation('accepted', {
        to: 'experimenting',
        actor: 'user',
        outcome: 'helped',
      }),
    ).toMatchObject({ ok: false, error: { code: 'outcome_not_allowed' } });
  });

  it('an invalid edge is reported before the feedback rules', () => {
    expect(transitionRecommendation('archived', { to: 'rejected', actor: 'user' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_transition', allowed: [] },
    });
  });

  it('every state has its own time stamp', () => {
    expect(new Set(Object.values(RECOMMENDATION_STAMPS)).size).toBe(RECOMMENDATION_STATUSES.length);
  });
});

const NOW = new Date('2026-03-18T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

function insight(key: string, n = 0): Insight {
  const [type, kind, id] = key.split(':') as [
    Insight['type'],
    'habit' | 'habits' | 'tasks',
    string,
  ];
  const range = { from: '2026-02-14', to: '2026-03-13' };
  const side = { range, sampleSize: 20 + n, periodsWithData: 4, values: { judged: 20 + n } };
  return {
    id: `v1:${key}:${range.from}..${range.to}`,
    key,
    type,
    subject: { kind, id: id === '-' ? null : id, name: null },
    metricId: 'habits.completion_rate',
    confidence: 'medium',
    range,
    evidence: { ...side, comparison: null },
    description: { key: 'description', params: { judged: 20 + n } },
    action: { key: 'action', params: {}, target: 'habits' },
    successMeasure: { key: 'success', params: { weeks: 4 } },
  };
}

const row = (
  id: string,
  insightKey: string,
  status: RecommendationStatus,
  at: Partial<Pick<RecommendationSyncRow, 'rejectedAt' | 'archivedAt'>> = {},
): RecommendationSyncRow => ({
  id,
  insightKey,
  status,
  rejectedAt: at.rejectedAt ?? null,
  archivedAt: at.archivedAt ?? null,
});

const A = 'high_completion:habit:a';
const B = 'low_completion:habit:b';
const C = 'completion_trend_up:habits:-';
const D = 'task_overload:tasks:-';

describe('recommendation sync plan (P6-04, ADR-0058)', () => {
  it('a first sync presents new insights up to the slot limit, in insight order', () => {
    const plan = planRecommendationSync({
      insights: [insight(A), insight(B), insight(C)],
      rows: [],
      now: NOW,
      limits: { maxPresented: 2 },
    });
    expect(plan.create.map((c) => [c.insight.key, c.present])).toEqual([
      [A, true],
      [B, true],
      [C, false],
    ]);
    expect(plan).toMatchObject({ present: [], archive: [], suppressed: 0, capped: false });
  });

  it('is idempotent: a second sync over the result changes nothing', () => {
    const plan = planRecommendationSync({
      insights: [insight(A), insight(B)],
      rows: [row('1', A, 'presented'), row('2', B, 'accepted')],
      now: NOW,
    });
    expect(plan).toEqual({ create: [], present: [], archive: [], suppressed: 2, capped: false });
  });

  it('queued insights get free slots first in insight order, refreshed to the current insight', () => {
    const fresh = insight(C, 5);
    const plan = planRecommendationSync({
      insights: [fresh, insight(D)],
      rows: [row('1', A, 'presented'), row('3', C, 'detected')],
      now: NOW,
      limits: { maxPresented: 2 },
    });
    expect(plan.present).toEqual([{ id: '3', insight: fresh }]);
    expect(plan.create.map((c) => [c.insight.key, c.present])).toEqual([[D, false]]);
  });

  it('a queued insight that is no longer detected is archived; a presented one is kept', () => {
    const plan = planRecommendationSync({
      insights: [],
      rows: [row('1', A, 'presented'), row('2', B, 'detected')],
      now: NOW,
    });
    expect(plan.archive).toEqual([{ id: '2', from: 'detected' }]);
    expect(plan.create).toEqual([]);
  });

  it('a rejection suppresses its key for the cooldown, then is archived and the insight returns', () => {
    const cooldown = RECOMMENDATION_LIMITS.cooldownDays;
    const within = planRecommendationSync({
      insights: [insight(A)],
      rows: [row('1', A, 'rejected', { rejectedAt: daysAgo(cooldown - 1) })],
      now: NOW,
    });
    expect(within).toMatchObject({ create: [], archive: [], suppressed: 1 });
    const after = planRecommendationSync({
      insights: [insight(A)],
      rows: [row('1', A, 'rejected', { rejectedAt: daysAgo(cooldown) })],
      now: NOW,
    });
    expect(after.archive).toEqual([{ id: '1', from: 'rejected' }]);
    expect(after.create.map((c) => c.insight.key)).toEqual([A]);
  });

  it('an archived key is suppressed for the cooldown from its rejection or its archive', () => {
    const cooldown = RECOMMENDATION_LIMITS.cooldownDays;
    const archived = (at: Date) => row('1', A, 'archived', { archivedAt: at });
    expect(
      planRecommendationSync({ insights: [insight(A)], rows: [archived(daysAgo(3))], now: NOW }),
    ).toMatchObject({ create: [], suppressed: 1 });
    expect(
      planRecommendationSync({
        insights: [insight(A)],
        rows: [archived(daysAgo(cooldown + 1))],
        now: NOW,
      }).create,
    ).toHaveLength(1);
    // Rejected 40 days ago, archived by the sync yesterday: the rejection is what counts.
    expect(
      planRecommendationSync({
        insights: [insight(A)],
        rows: [row('1', A, 'archived', { rejectedAt: daysAgo(40), archivedAt: daysAgo(1) })],
        now: NOW,
      }).create,
    ).toHaveLength(1);
  });

  it('the newest closed row of a key decides', () => {
    const plan = planRecommendationSync({
      insights: [insight(A)],
      rows: [
        row('1', A, 'archived', { archivedAt: daysAgo(90) }),
        row('2', A, 'archived', { archivedAt: daysAgo(2) }),
      ],
      now: NOW,
    });
    expect(plan).toMatchObject({ create: [], suppressed: 1 });
  });

  it('stops creating rows at the per-user cap', () => {
    const plan = planRecommendationSync({
      insights: [insight(A), insight(B), insight(C)],
      rows: [row('1', D, 'archived', { archivedAt: daysAgo(100) })],
      now: NOW,
      limits: { maxRows: 2 },
    });
    expect(plan.create.map((c) => c.insight.key)).toEqual([A]);
    expect(plan.capped).toBe(true);
  });

  it('a duplicate key in the insights is planned once', () => {
    const plan = planRecommendationSync({
      insights: [insight(A), insight(A, 1)],
      rows: [],
      now: NOW,
    });
    expect(plan.create).toHaveLength(1);
  });

  it('is deterministic', () => {
    const args = {
      insights: [insight(A), insight(B), insight(C), insight(D)],
      rows: [row('9', B, 'detected'), row('8', C, 'rejected', { rejectedAt: daysAgo(60) })],
      now: NOW,
      limits: { maxPresented: 2 },
    };
    expect(planRecommendationSync(args)).toEqual(planRecommendationSync(args));
  });
});
