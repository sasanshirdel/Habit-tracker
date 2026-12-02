import { describe, expect, it } from 'vitest';
import { generatedReviewListQuerySchema } from './generated-reviews.js';

describe('generated review queries (P6-06, ADR-0060)', () => {
  it('kind is weekly or monthly; limit 1..52, default 12', () => {
    expect(generatedReviewListQuerySchema.parse({})).toEqual({ limit: 12 });
    expect(generatedReviewListQuerySchema.parse({ kind: 'monthly', limit: '3' })).toEqual({
      kind: 'monthly',
      limit: 3,
    });
    expect(generatedReviewListQuerySchema.safeParse({ kind: 'daily' }).success).toBe(false);
    expect(generatedReviewListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(generatedReviewListQuerySchema.safeParse({ limit: 53 }).success).toBe(false);
    expect(generatedReviewListQuerySchema.safeParse({ extra: 1 }).success).toBe(false);
  });
});
