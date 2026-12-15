import { money, PaymentError, type PaymentRegistry, type RefundLookup } from '@habit/payments';
import { Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../database/index.js';
import { BILLING_SCHEDULES } from './lifecycle-scan.js';
import { REFUND_RESEND_WINDOW_MS } from './payment-refunds.service.js';
import type { PaymentWebhookService } from './payment-webhooks.service.js';
import {
  REFUND_RECONCILE_POLICY,
  REFUNDS_RECONCILE_JOB,
  REFUNDS_RECONCILE_SCHEDULE,
  RefundsReconcileService,
} from './refunds-reconcile.js';

// Unit (backlog P9-10 part 2, piece C, ADR-0103): the stuck-refund sweep's decisions against a
// scripted database and gateway. The real flow (webhook path, locks, exactly-once with a
// concurrent webhook) is covered by test/refunds-reconcile.int.test.ts.

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

const NOW = new Date('2027-01-25T10:00:00.000Z');
const HOUR = 3_600_000;
const KEY = 'refund:6f1d7c1e-4b8a-4c41-9a51-0d3a1c2b3e4f';

interface Row {
  id: string;
  payment_id: string;
  provider: string;
  provider_refund_ref: string | null;
  amount_minor: bigint;
  currency: string;
  status: string;
  idempotency_key: string;
  created_at: Date;
  provider_ref: string;
  purpose: string;
}

function stuck(overrides: Partial<Row> = {}): Row {
  return {
    id: '0190f0a0-0000-7000-8000-000000000001',
    payment_id: '0190f0a0-0000-7000-8000-0000000000aa',
    provider: 'stripe',
    provider_refund_ref: null,
    amount_minor: 250n,
    currency: 'USD',
    status: 'requested',
    idempotency_key: KEY,
    created_at: new Date(NOW.getTime() - 2 * HOUR),
    provider_ref: 'cs_test_abc',
    purpose: 'initial',
    ...overrides,
  };
}

function harness(opts: {
  rows?: Row[];
  lookup?: () => Promise<RefundLookup>;
  locked?: boolean;
  anyEnabled?: boolean;
  known?: string[];
  process?: string;
}) {
  const sql: string[] = [];
  const text = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ');
  const queryRaw = vi.fn((strings: TemplateStringsArray) => {
    const q = text(strings);
    sql.push(q);
    if (q.includes('pg_try_advisory_xact_lock')) {
      return Promise.resolve([{ locked: opts.locked ?? true }]);
    }
    if (q.includes('FROM payment_refunds r JOIN payments')) return Promise.resolve(opts.rows ?? []);
    if (q.includes('INSERT INTO payment_webhook_events')) return Promise.resolve([{ id: 'evt-1' }]);
    if (q.includes('SELECT provider_refund_ref AS ref')) {
      return Promise.resolve((opts.known ?? []).map((ref) => ({ ref })));
    }
    return Promise.resolve([]);
  });
  const executeRaw = vi.fn((strings: TemplateStringsArray) => {
    sql.push(text(strings));
    return Promise.resolve(1);
  });
  const db = { $queryRaw: queryRaw, $executeRaw: executeRaw };
  const prisma = {
    ...db,
    $transaction: vi.fn((fn: (tx: typeof db) => Promise<unknown>) => fn(db)),
    paymentWebhookEvent: { findUnique: vi.fn(() => Promise.resolve({ id: 'evt-1' })) },
  } as unknown as PrismaService;
  const retrieveRefund = vi.fn(
    opts.lookup ??
      (() =>
        Promise.resolve<RefundLookup>({
          found: false,
          provider: 'stripe',
          exhaustive: true,
          unkeyed: [],
        })),
  );
  const gateway = {
    id: 'stripe',
    enabled: true,
    supports: (q: string) => q === 'refund_full' || q === 'refund_partial',
    retrieveRefund,
  };
  const registry = {
    config: {
      anyEnabled: opts.anyEnabled ?? true,
      provider: 'none',
      routes: { IRR: 'none', USD: 'stripe' },
    },
    byProvider: (id: string) => (id === 'stripe' ? gateway : undefined),
  } as unknown as PaymentRegistry;
  const process = vi.fn(() => Promise.resolve(opts.process ?? 'processed'));
  const webhooks = { process } as unknown as PaymentWebhookService;
  const service = new RefundsReconcileService(prisma, webhooks, registry);
  const wrote = (fragment: string) => sql.some((q) => q.includes(fragment));
  return { service, retrieveRefund, process, sql, wrote };
}

const found = (status: 'pending' | 'succeeded' | 'failed', extra: object = {}): RefundLookup => ({
  found: true,
  provider: 'stripe',
  paymentRef: 'pi_test_123',
  refund: {
    refundRef: 're_test_1',
    status,
    amount: money(250, 'USD'),
    refundKey: KEY,
    ...extra,
  },
});

describe('stuck-refund sweep schedule (ADR-0103)', () => {
  it('runs every 15 minutes at minutes no other billing job uses, on the system queue', () => {
    expect(REFUNDS_RECONCILE_JOB.name).toBe('billing.refunds-reconcile');
    expect(REFUNDS_RECONCILE_JOB.queue).toBe('system');
    expect(REFUNDS_RECONCILE_SCHEDULE).toMatchObject({
      id: 'billing.refunds-reconcile-15m',
      cron: '8-53/15 * * * *',
    });
    expect(BILLING_SCHEDULES.map((s) => s.id)).toContain('billing.refunds-reconcile-15m');
  });

  it('waits 30 minutes before a lookup and 24 hours before deciding a refund was never made', () => {
    expect(REFUND_RECONCILE_POLICY.stuckAfterMs).toBe(30 * 60_000);
    expect(REFUND_RECONCILE_POLICY.notFoundAfterMs).toBe(24 * HOUR);
    expect(REFUND_RECONCILE_POLICY.batchSize).toBeLessThanOrEqual(100);
    // A requested refund is never re-sent once Stripe may have forgotten its key.
    expect(REFUND_RESEND_WINDOW_MS).toBeLessThan(REFUND_RECONCILE_POLICY.notFoundAfterMs);
  });
});

describe('RefundsReconcileService', () => {
  it('does nothing while no provider with refunds is enabled', async () => {
    const h = harness({ anyEnabled: false, rows: [stuck()] });
    expect(await h.service.reconcile(NOW)).toMatchObject({ checked: 0, locked: false });
    expect(h.sql).toEqual([]);
  });

  it('skips the run when another instance holds the advisory lock', async () => {
    const h = harness({ locked: false, rows: [stuck()] });
    expect(await h.service.reconcile(NOW)).toMatchObject({ checked: 0, locked: true });
    expect(h.retrieveRefund).not.toHaveBeenCalled();
  });

  it('caps the batch and only takes old, unflagged, open refunds of enabled providers', async () => {
    const h = harness({ rows: [] });
    await h.service.reconcile(NOW);
    const select = h.sql.find((q) => q.includes('FROM payment_refunds r JOIN payments'))!;
    expect(select).toContain("r.status IN ('requested', 'pending')");
    expect(select).toContain('r.review_required_at IS NULL');
    expect(select).toContain('LIMIT ?');
  });

  it('found: stores the answer as a refund.updated event and applies it through the webhook path', async () => {
    const h = harness({ rows: [stuck()], lookup: () => Promise.resolve(found('succeeded')) });
    expect(await h.service.reconcile(NOW)).toMatchObject({ checked: 1, settled: 1 });
    expect(h.retrieveRefund).toHaveBeenCalledWith({
      providerRef: 'cs_test_abc',
      refundRef: null,
      idempotencyKey: KEY,
    });
    expect(h.wrote('INSERT INTO payment_webhook_events')).toBe(true);
    expect(h.process).toHaveBeenCalledWith('evt-1', NOW);
  });

  it('found pending → advanced; already applied by the webhook → unchanged; dead-lettered → review', async () => {
    let h = harness({ rows: [stuck()], lookup: () => Promise.resolve(found('pending')) });
    expect(await h.service.reconcile(NOW)).toMatchObject({ advanced: 1 });
    h = harness({
      rows: [stuck()],
      lookup: () => Promise.resolve(found('succeeded')),
      process: 'ignored',
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ unchanged: 1 });
    h = harness({
      rows: [stuck()],
      lookup: () => Promise.resolve(found('succeeded')),
      process: 'dead',
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ review: 1 });
    expect(h.wrote('review_required_at = ?')).toBe(true);
  });

  it('a provider refund that disagrees with ours is flagged, never applied', async () => {
    let h = harness({
      rows: [stuck()],
      lookup: () => Promise.resolve(found('succeeded', { amount: money(999, 'USD') })),
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ review: 1 });
    expect(h.process).not.toHaveBeenCalled();
    h = harness({
      rows: [stuck()],
      lookup: () => Promise.resolve(found('succeeded', { refundKey: 'refund:other-key-123' })),
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ review: 1 });
    expect(h.process).not.toHaveBeenCalled();
  });

  it('not found within 24 hours: left alone (no release, no flag)', async () => {
    const h = harness({ rows: [stuck({ created_at: new Date(NOW.getTime() - 23 * HOUR) })] });
    expect(await h.service.reconcile(NOW)).toMatchObject({ waiting: 1, released: 0, review: 0 });
    expect(h.wrote("status = 'failed'")).toBe(false);
    expect(h.wrote('review_required_at = ?')).toBe(false);
  });

  it('not found after 24 hours and certainly never made: failed and released', async () => {
    const h = harness({ rows: [stuck({ created_at: new Date(NOW.getTime() - 25 * HOUR) })] });
    expect(await h.service.reconcile(NOW)).toMatchObject({ released: 1 });
    expect(h.wrote("status = 'failed', failure_code = 'reconcile_not_found'")).toBe(true);
    expect(h.wrote('FOR UPDATE')).toBe(true);
  });

  it('not found after 24 hours but not certain: flagged for review, the amount stays held', async () => {
    const old = new Date(NOW.getTime() - 25 * HOUR);
    const cases: { lookup: RefundLookup; row?: Partial<Row>; known?: string[] }[] = [
      // The list was cut short.
      { lookup: { found: false, provider: 'stripe', exhaustive: false, unkeyed: [] } },
      // A refund without our key, with our amount, unknown to the ledger, could be ours.
      {
        lookup: {
          found: false,
          provider: 'stripe',
          exhaustive: true,
          unkeyed: [
            { refundRef: 're_x', status: 'succeeded', amount: money(250, 'USD'), refundKey: null },
          ],
        },
      },
      // Stripe once gave us an id it no longer knows.
      {
        lookup: { found: false, provider: 'stripe', exhaustive: false, unkeyed: [] },
        row: { provider_refund_ref: 're_gone', status: 'pending' },
      },
    ];
    for (const c of cases) {
      const h = harness({
        rows: [stuck({ created_at: old, ...c.row })],
        lookup: () => Promise.resolve(c.lookup),
      });
      expect(await h.service.reconcile(NOW)).toMatchObject({ review: 1, released: 0 });
      expect(h.wrote("status = 'failed'")).toBe(false);
    }
    // The same-amount refund is already in our ledger (a Dashboard refund we recorded): certain.
    const h = harness({
      rows: [stuck({ created_at: old })],
      known: ['re_x'],
      lookup: () =>
        Promise.resolve({
          found: false,
          provider: 'stripe',
          exhaustive: true,
          unkeyed: [
            { refundRef: 're_x', status: 'succeeded', amount: money(250, 'USD'), refundKey: null },
          ],
        }),
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ released: 1 });
  });

  it('a lookup outage is an error retried next run; a permanent refusal past 24 h is flagged', async () => {
    const outage = () =>
      Promise.reject(
        new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', { provider: 'stripe', retryable: true }),
      );
    let h = harness({
      rows: [stuck({ created_at: new Date(NOW.getTime() - 30 * HOUR) })],
      lookup: outage,
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ errors: 1, review: 0 });
    expect(h.wrote('reconcile_checked_at = ?')).toBe(true);
    const refused = () =>
      Promise.reject(new PaymentError('PAYMENT_NOT_FOUND', { provider: 'stripe' }));
    h = harness({
      rows: [stuck({ created_at: new Date(NOW.getTime() - 2 * HOUR) })],
      lookup: refused,
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ errors: 1, review: 0 });
    h = harness({
      rows: [stuck({ created_at: new Date(NOW.getTime() - 30 * HOUR) })],
      lookup: refused,
    });
    expect(await h.service.reconcile(NOW)).toMatchObject({ review: 1 });
  });
});
