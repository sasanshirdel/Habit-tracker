// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type {
  BillingCoupon,
  BillingPlan,
  BillingReconciliation,
  BillingWebhookEvent,
} from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { BillingAdmin } from './billing-admin';
import { couponBodyOf, minorAmountOf, type CouponForm } from './billing-operations';

// P10-08 part 2 (ADR-0095): payment operations (read-only), coupons (create / deactivate through
// step-up with a reason and a per-attempt request key) and plan draft versions (create / publish /
// discard), each only with its permission.

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));

const stepUp = vi.hoisted(() => ({ calls: 0 }));
const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('./step-up-provider', () => ({
  StepUpCancelled: class StepUpCancelled extends Error {},
  useStepUp:
    () =>
    <T,>(action: () => Promise<T>) => {
      stepUp.calls += 1;
      return action();
    },
}));
vi.mock('./session-provider', () => ({
  useSession: () => ({ session: { permissions: session.permissions } }),
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER = '0190f0e8-0000-7000-8000-0000000000bb';

const summary: BillingReconciliation = {
  asOf: '2026-12-14T10:00:00.000Z',
  schedule: '33 * * * *',
  policy: { maxChecks: 10, pendingAfterMinutes: 15, webhookRetentionDays: 90 },
  payments: {
    pending: 4,
    dueForCheck: 2,
    unreconciled: 1,
    oldestPendingAt: '2026-12-13T10:00:00.000Z',
    failedLast7Days: 7,
  },
  webhooks: { stuck: 0, failed: 3, dead: 1, received: 0 },
};

const webhook: BillingWebhookEvent = {
  id: 'w1',
  provider: 'fake',
  providerEventId: 'evt_123',
  providerRef: 'fake_ref_1',
  kind: 'payment.declined',
  purpose: 'initial',
  status: 'dead',
  errorCode: 'payment_not_found',
  attempts: 6,
  nextAttemptAt: null,
  amountMinor: 499,
  currency: 'USD',
  userId: USER,
  paymentId: null,
  occurredAt: '2026-12-13T10:00:00.000Z',
  receivedAt: '2026-12-13T10:00:00.000Z',
  processedAt: null,
};

const coupon: BillingCoupon = {
  id: 'c1',
  code: 'SPRING27',
  kind: 'percent',
  percentOff: 20,
  amountOffIrr: null,
  amountOffUsd: null,
  planKeys: [],
  intervals: [],
  validFrom: null,
  validUntil: '2027-03-20',
  maxRedemptions: 100,
  perUserLimit: 1,
  firstTimeOnly: false,
  active: true,
  claimed: 3,
  redeemed: 2,
  description: null,
  createdBy: 'admin:x',
  createdAt: '2026-12-01T00:00:00.000Z',
  deactivatedAt: null,
};

const version = (over: Partial<BillingPlan['versions'][number]>) => ({
  id: 'v1',
  version: 1,
  status: 'published',
  publishedAt: '2026-12-01T00:00:00.000Z',
  retiredAt: null,
  entitlements: [],
  prices: [
    { currency: 'USD', amountMinor: 499, interval: 'month', active: true, placeholder: false },
  ],
  liveSubscriptions: 3,
  ...over,
});

const plan: BillingPlan = {
  key: 'pro',
  names: { en: 'Pro', fa: 'حرفه‌ای' },
  active: true,
  versions: [version({})],
};
const planWithDraft: BillingPlan = {
  ...plan,
  versions: [
    version({
      id: 'v2',
      version: 2,
      status: 'draft',
      publishedAt: null,
      prices: [
        { currency: 'USD', amountMinor: 599, interval: 'month', active: true, placeholder: false },
      ],
      liveSubscriptions: 0,
    }),
    version({}),
  ],
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <BillingAdmin />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const BILLING_ADMIN = [
  'plans.read',
  'plans.write',
  'payments.read',
  'coupons.read',
  'coupons.write',
];

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = [...BILLING_ADMIN];
  http.get.mockImplementation((path: string) => {
    if (path.endsWith('/operations/reconciliation')) return Promise.resolve(summary);
    if (path.endsWith('/operations/webhooks'))
      return Promise.resolve({ items: [webhook], nextCursor: null });
    if (path.endsWith('/coupons')) return Promise.resolve({ items: [coupon] });
    if (path.endsWith('/plans')) return Promise.resolve({ items: [plan] });
    if (path.endsWith('/gateways')) return Promise.resolve({ items: [] });
    return Promise.resolve({ items: [], nextCursor: null });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('billing part 2 on the Billing page', () => {
  it('shows the reconciliation summary and problem webhooks — identifiers only', async () => {
    const { container } = renderPage();
    expect(await screen.findByText('Unreconciled (checks exhausted): 1')).toBeTruthy();
    expect(screen.getByText('Failed in the last 7 days: 7')).toBeTruthy();
    expect(screen.getByText('Dead notifications (retries exhausted): 1')).toBeTruthy();
    expect(await screen.findByText('evt_123')).toBeTruthy();
    expect(screen.getByText('payment_not_found')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/billing/operations/webhooks', {
      status: 'problems',
    });
    expect(http.get).toHaveBeenCalledWith('/admin/billing/operations/payments', {
      state: 'failed',
    });
    expect(container.textContent?.toLowerCase()).not.toMatch(/idempotency|payload/);
  });

  it('creates a coupon through step-up with a reason and a fresh request key', async () => {
    http.post.mockResolvedValue({
      changed: true,
      item: { ...coupon, id: 'c2', code: 'WINTER27', percentOff: 15, claimed: 0, redeemed: 0 },
    });
    renderPage();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Code (4–32 letters or digits)'), 'winter27');
    await user.type(screen.getByLabelText('Percent off (1–99)'), '150');
    await user.click(screen.getByRole('button', { name: 'Create coupon' }));
    expect(screen.getByText('Check the code, the discount and the optional fields.')).toBeTruthy();
    await user.clear(screen.getByLabelText('Percent off (1–99)'));
    await user.type(screen.getByLabelText('Percent off (1–99)'), '15');
    await user.click(screen.getByRole('button', { name: 'Create coupon' }));
    expect(screen.getByText('Enter a reason of 3 to 200 characters.')).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.type(
      within(screen.getByRole('region', { name: 'Coupons' })).getByLabelText(
        'Reason (shown in the audit log)',
      ),
      'Winter sale',
    );
    await user.click(screen.getByRole('button', { name: 'Create coupon' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, body] = http.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/admin/billing/coupons');
    expect(body).toMatchObject({ code: 'winter27', percentOff: 15, reason: 'Winter sale' });
    expect(body.requestKey).toMatch(UUID);
    expect(stepUp.calls).toBe(1);
    expect(await screen.findByText('WINTER27')).toBeTruthy();
  });

  it('deactivates a coupon only after a confirmation with a reason', async () => {
    http.post.mockResolvedValue({ changed: true, item: { ...coupon, active: false } });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Deactivate' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason (shown in the audit log)'), 'Over');
    await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/admin/billing/coupons/c1/deactivate', {
        reason: 'Over',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    expect(await screen.findByText('Deactivated')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Deactivate' })).toBeNull();
  });

  it('creates a draft version with edited prices, then publishes it after a confirmation', async () => {
    http.post.mockResolvedValueOnce({ changed: true, item: planWithDraft });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New draft version' }));
    const amount = screen.getByLabelText('USD / month');
    await user.clear(amount);
    await user.type(amount, '5.99');
    await user.type(
      within(screen.getByTestId('billing-plans')).getByLabelText('Reason (shown in the audit log)'),
      'Price rise',
    );
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(screen.getByText('Enter each price as a whole number of minor units.')).toBeTruthy();
    await user.clear(amount);
    await user.type(amount, '599');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/admin/billing/plans/pro/drafts', {
        prices: [{ currency: 'USD', interval: 'month', amountMinor: 599, active: true }],
        reason: 'Price rise',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    expect(await screen.findByText('Draft version 2')).toBeTruthy();

    http.post.mockResolvedValueOnce({
      changed: true,
      item: {
        ...plan,
        versions: [
          { ...planWithDraft.versions[0]!, status: 'published' },
          { ...plan.versions[0]!, status: 'retired' },
        ],
      },
    });
    await user.type(
      within(screen.getByTestId('billing-plans')).getByLabelText('Reason (shown in the audit log)'),
      'Go live',
    );
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    expect(http.post).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenLastCalledWith('/admin/billing/plans/versions/v2/publish', {
        reason: 'Go live',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    expect(stepUp.calls).toBe(2);
    expect(await screen.findByRole('button', { name: 'New draft version' })).toBeTruthy();
  });

  it('shows a refusal from the API as a localized message', async () => {
    http.post.mockRejectedValue(new ApiError('ADMIN_COUPON_REFUSED', 'refused', 409));
    renderPage();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Code (4–32 letters or digits)'), 'SPRING27');
    await user.type(screen.getByLabelText('Percent off (1–99)'), '10');
    await user.type(
      within(screen.getByRole('region', { name: 'Coupons' })).getByLabelText(
        'Reason (shown in the audit log)',
      ),
      'Duplicate',
    );
    await user.click(screen.getByRole('button', { name: 'Create coupon' }));
    expect(await screen.findByText('This coupon change is not possible.')).toBeTruthy();
  });

  it('an analyst (plans.read, coupons.read) only reads: no forms, no operations', async () => {
    session.permissions = ['dashboard.read', 'plans.read', 'coupons.read', 'ai.read'];
    renderPage();
    expect(await screen.findByText('SPRING27')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create coupon' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deactivate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New draft version' })).toBeNull();
    expect(screen.queryByText('Payment operations')).toBeNull();
    expect(http.get).not.toHaveBeenCalledWith('/admin/billing/operations/reconciliation');
  });

  it('renders in Persian (fa) with the same structure', async () => {
    renderPage('fa');
    expect(await screen.findByText('عملیات پرداخت')).toBeTruthy();
    expect(screen.getByText('کوپن‌ها')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'نسخه پیش‌نویس جدید' })).toBeTruthy();
  });
});

describe('part 2 form helpers', () => {
  const form = (over: Partial<CouponForm>): CouponForm => ({
    code: 'SPRING27',
    kind: 'percent',
    percentOff: '20',
    amountOffIrr: '',
    amountOffUsd: '',
    validUntil: '',
    maxRedemptions: '',
    reason: 'x',
    ...over,
  });

  it('minorAmountOf: whole minor units only', () => {
    expect(minorAmountOf(' 499 ')).toBe(499);
    expect(minorAmountOf('4.99')).toBeUndefined();
    expect(minorAmountOf('-1')).toBeUndefined();
    expect(minorAmountOf('')).toBeUndefined();
  });

  it('couponBodyOf: percent 1–99 or whole-Toman / cent amounts; optional day and total', () => {
    expect(couponBodyOf(form({}))).toEqual({ code: 'SPRING27', percentOff: 20 });
    expect(couponBodyOf(form({ percentOff: '100' }))).toBeNull();
    expect(couponBodyOf(form({ code: 'AB' }))).toBeNull();
    expect(
      couponBodyOf(form({ kind: 'fixed', amountOffIrr: '500000', amountOffUsd: '200' })),
    ).toEqual({ code: 'SPRING27', amountOffIrr: 500000, amountOffUsd: 200 });
    expect(couponBodyOf(form({ kind: 'fixed', amountOffIrr: '500005' }))).toBeNull();
    expect(couponBodyOf(form({ kind: 'fixed' }))).toBeNull();
    expect(couponBodyOf(form({ validUntil: '2027-03-20', maxRedemptions: '50' }))).toEqual({
      code: 'SPRING27',
      percentOff: 20,
      validUntil: '2027-03-20',
      maxRedemptions: 50,
    });
    expect(couponBodyOf(form({ validUntil: '20.03.2027' }))).toBeNull();
  });
});
