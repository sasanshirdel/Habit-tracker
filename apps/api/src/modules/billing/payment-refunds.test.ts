import { describe, expect, it } from 'vitest';
import { REFUND_REASONS } from '@habit/payments';
import {
  isRefundTransition,
  REFUND_HOLDING_STATUSES,
  REFUND_STATUSES,
  refundIdempotencyKey,
  RefundRefused,
  toRefundView,
} from './payment-refunds.service.js';

// Unit (backlog P9-10 part 1, ADR-0101): the pure parts of refunds. The flow itself (hold,
// provider call, webhooks, database guards) is integration-tested in payment-refunds.int.test.ts.
describe('refund statuses', () => {
  it('move forward only, like the payment_refunds_guard trigger', () => {
    const allowed = new Set([
      'requested>pending',
      'requested>succeeded',
      'requested>failed',
      'requested>canceled',
      'pending>succeeded',
      'pending>failed',
      'pending>canceled',
      // A refund that succeeded can still fail at the bank.
      'succeeded>failed',
    ]);
    for (const from of REFUND_STATUSES) {
      for (const to of REFUND_STATUSES) {
        expect(isRefundTransition(from, to), `${from} → ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it('only requested, pending and succeeded refunds hold money', () => {
    expect([...REFUND_HOLDING_STATUSES].sort()).toEqual(['pending', 'requested', 'succeeded']);
  });

  it('reason codes are the database CHECK list', () => {
    expect([...REFUND_REASONS]).toEqual([
      'requested_by_customer',
      'duplicate',
      'fraudulent',
      'other',
    ]);
  });
});

describe('refund keys and views', () => {
  it('derives a stable provider idempotency key from the request key', () => {
    const k = '0b6f4c1e-9a7d-4c1b-8f2e-1d3c5b7a9e0f';
    expect(refundIdempotencyKey(k)).toBe(`refund:${k}`);
    expect(refundIdempotencyKey(k.toUpperCase())).toBe(`refund:${k}`);
    expect(refundIdempotencyKey(k)).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it('a view carries integer minor units and never the idempotency key', () => {
    const view = toRefundView({
      id: 'r1',
      payment_id: 'p1',
      user_id: 'u1',
      provider: 'stripe',
      provider_refund_ref: 're_A',
      amount_minor: 199n,
      currency: 'USD',
      status: 'pending',
      reason: 'duplicate',
      origin: 'api',
      requested_by: 'admin:abc',
      failure_code: null,
      created_at: new Date('2027-01-22T09:00:00Z'),
      settled_at: null,
    });
    expect(view).toMatchObject({ amountMinor: 199, status: 'pending', settledAt: null });
    expect(JSON.stringify(view)).not.toContain('refund:');
  });

  it('refusals carry a reason code and, for provider refusals, the provider code only', () => {
    const e = new RefundRefused('provider_refused', 'refund_exceeds_captured');
    expect(e).toMatchObject({
      reason: 'provider_refused',
      providerCode: 'refund_exceeds_captured',
    });
    expect(e.message).toBe('Refund refused: provider_refused');
  });
});
