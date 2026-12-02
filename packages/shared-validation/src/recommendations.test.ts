import { describe, expect, it } from 'vitest';
import {
  recommendationListQuerySchema,
  recommendationTransitionSchema,
} from './recommendations.js';

// Input rules of the recommendation lifecycle (P6-04, ADR-0058).
describe('recommendation input rules', () => {
  it('needs a target state and expectedVersion', () => {
    expect(recommendationTransitionSchema.safeParse({ to: 'accepted' }).success).toBe(false);
    expect(
      recommendationTransitionSchema.safeParse({ to: 'nope', expectedVersion: 1 }).success,
    ).toBe(false);
    expect(recommendationTransitionSchema.parse({ to: 'accepted', expectedVersion: 2 })).toEqual({
      to: 'accepted',
      expectedVersion: 2,
    });
    expect(
      recommendationTransitionSchema.safeParse({ to: 'accepted', expectedVersion: 1, x: 1 })
        .success,
    ).toBe(false);
  });

  it('a rejection needs a reason; the note is trimmed, blank → null, at most 500 characters', () => {
    expect(
      recommendationTransitionSchema.safeParse({ to: 'rejected', expectedVersion: 1 }).success,
    ).toBe(false);
    expect(
      recommendationTransitionSchema.parse({
        to: 'rejected',
        expectedVersion: 1,
        feedback: { reason: 'too_hard', note: '  later\r\n ' },
      }).feedback,
    ).toEqual({ reason: 'too_hard', note: 'later' });
    expect(
      recommendationTransitionSchema.parse({
        to: 'rejected',
        expectedVersion: 1,
        feedback: { reason: 'other', note: '   ' },
      }).feedback,
    ).toEqual({ reason: 'other', note: null });
    const note = (n: number) =>
      recommendationTransitionSchema.safeParse({
        to: 'rejected',
        expectedVersion: 1,
        feedback: { reason: 'other', note: 'x'.repeat(n) },
      }).success;
    expect(note(500)).toBe(true);
    expect(note(501)).toBe(false);
    expect(
      recommendationTransitionSchema.safeParse({
        to: 'rejected',
        expectedVersion: 1,
        feedback: { reason: 'bored' },
      }).success,
    ).toBe(false);
  });

  it('feedback only with rejected / archived; an outcome only and always with evaluated', () => {
    const ok = (body: object) =>
      recommendationTransitionSchema.safeParse({ expectedVersion: 1, ...body }).success;
    expect(ok({ to: 'archived', feedback: { reason: 'not_relevant' } })).toBe(true);
    expect(ok({ to: 'accepted', feedback: { reason: 'not_relevant' } })).toBe(false);
    expect(ok({ to: 'evaluated' })).toBe(false);
    expect(ok({ to: 'evaluated', outcome: 'helped' })).toBe(true);
    expect(ok({ to: 'experimenting', outcome: 'helped' })).toBe(false);
  });

  it('lists `presented` by default and takes a comma-separated status filter', () => {
    expect(recommendationListQuerySchema.parse({})).toEqual({ limit: 50, status: ['presented'] });
    expect(
      recommendationListQuerySchema.parse({ status: 'accepted,experimenting, evaluated,accepted' })
        .status,
    ).toEqual(['accepted', 'experimenting', 'evaluated']);
    expect(recommendationListQuerySchema.safeParse({ status: 'accepted,bogus' }).success).toBe(
      false,
    );
    expect(recommendationListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });
});
