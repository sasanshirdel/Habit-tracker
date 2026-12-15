// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { BillingPayment, BillingRefund, BillingWebhookEvent } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { BillingAdmin } from './billing-admin';
import {
  majorToMinor,
  refundErrorKey,
  refundableMinor,
  validRefundReason,
} from './billing-refunds';

// P9-10 part 2, piece B (ADR-0102): refund history per payment and recent refunds
// (`payments.read`), the refund dialog only with `payments.refund` — full or partial, Stripe reason
// code, reason, confirmation, step-up, one request key per dialog reused on an outage retry.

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
const AT = '2026-12-14T10:00:00.000Z';

const payment: BillingPayment = {
  id: 'p1',
  userId: USER,
  provider: 'stripe',
  providerRef: 'cs_test_1',
  purpose: 'initial',
  planKey: 'pro',
  billingInterval: 'year',
  status: 'partially_refunded',
  amountMinor: 3999,
  refundedMinor: 1000,
  currency: 'USD',
  failureCode: null,
  createdAt: AT,
  settledAt: AT,
};
const zarinpalPayment: BillingPayment = {
  ...payment,
  id: 'p2',
  provider: 'zarinpal',
  providerRef: 'A000001',
  status: 'succeeded',
  amountMinor: 1_990_000,
  refundedMinor: 0,
  currency: 'IRR',
};

const refund = (over: Partial<BillingRefund>): BillingRefund => ({
  id: 'r1',
  paymentId: 'p1',
  userId: USER,
  provider: 'stripe',
  providerRefundRef: 're_1',
  amountMinor: 1000,
  currency: 'USD',
  status: 'succeeded',
  reasonCode: 'requested_by_customer',
  origin: 'api',
  requestedBy: 'admin:owner-1',
  failureCode: null,
  createdAt: AT,
  settledAt: AT,
  ...over,
});
const succeeded = refund({});
const failed = refund({
  id: 'r2',
  status: 'failed',
  failureCode: 'refund_failed',
  amountMinor: 500,
});

const reversedWebhook: BillingWebhookEvent = {
  id: 'w1',
  provider: 'stripe',
  providerEventId: 'evt_rev',
  providerRef: 'cs_test_1',
  kind: 'refund.updated',
  purpose: 'initial',
  status: 'processed',
  errorCode: 'refund_reversed',
  attempts: 1,
  nextAttemptAt: null,
  amountMinor: 500,
  currency: 'USD',
  userId: USER,
  paymentId: 'p1',
  occurredAt: AT,
  receivedAt: AT,
  processedAt: AT,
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

const OWNER = ['payments.read', 'payments.refund'];

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = [...OWNER];
  http.get.mockImplementation((path: string) => {
    if (path === '/admin/billing/payments')
      return Promise.resolve({ items: [payment, zarinpalPayment], nextCursor: null });
    if (path === '/admin/billing/payments/p1/refunds')
      return Promise.resolve({ items: [succeeded] });
    if (path === '/admin/billing/payments/p2/refunds') return Promise.resolve({ items: [] });
    if (path === '/admin/billing/refunds') return Promise.resolve({ items: [succeeded, failed] });
    if (path === '/admin/billing/operations/webhooks')
      return Promise.resolve({ items: [reversedWebhook], nextCursor: null });
    if (path === '/admin/billing/gateways') return Promise.resolve({ items: [] });
    if (path === '/admin/billing/operations/reconciliation') return new Promise(() => undefined);
    return Promise.resolve({ items: [], nextCursor: null });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const paymentsSection = () => screen.getByRole('region', { name: 'Recent payments' });

async function openStripeRefunds(user: ReturnType<typeof userEvent.setup>) {
  await within(paymentsSection()).findByText('$39.99');
  const [first] = within(paymentsSection()).getAllByRole('button', { name: 'Refunds' });
  await user.click(first!);
  return within(await within(paymentsSection()).findByTestId('payment-refunds'));
}

async function fillPartial(
  user: ReturnType<typeof userEvent.setup>,
  amount: string,
  reason = 'Customer asked',
) {
  const dialog = within(await screen.findByRole('dialog'));
  await user.selectOptions(dialog.getByLabelText('What to refund'), 'partial');
  await user.type(dialog.getByLabelText('Amount in USD (at most $29.99)'), amount);
  await user.selectOptions(dialog.getByLabelText('Reason sent to Stripe'), 'duplicate');
  await user.type(
    dialog.getByLabelText('Reason (kept in the audit log, never sent to Stripe)'),
    reason,
  );
  return dialog;
}

describe('refunds on the Billing page', () => {
  it('lists recent refunds and marks failed ones for review', async () => {
    renderPage();
    const recent = within(await screen.findByTestId('recent-refunds'));
    expect(recent.getByText('Succeeded')).toBeTruthy();
    expect(recent.getByText('Failed')).toBeTruthy();
    expect(recent.getAllByText('Needs review')).toHaveLength(1);
    expect(recent.getByText('refund_failed')).toBeTruthy();
    expect(screen.getByText('1 refund needs review.')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/billing/refunds', { limit: 50 });
    expect(screen.getByTestId('recent-refunds').textContent?.toLowerCase()).not.toMatch(
      /idempotency|requestkey/,
    );
  });

  it('highlights a reversed refund among the payment notifications', async () => {
    renderPage();
    expect(await screen.findByTestId('refund-reversed')).toBeTruthy();
    expect(screen.getByText(/a refund that had succeeded failed at the bank/)).toBeTruthy();
  });

  it('loads a payment refund history on demand and shows what is still refundable', async () => {
    renderPage();
    const user = userEvent.setup();
    expect(http.get).not.toHaveBeenCalledWith('/admin/billing/payments/p1/refunds');
    const panel = await openStripeRefunds(user);
    expect(await panel.findByText('Still refundable: $29.99')).toBeTruthy();
    expect(panel.getByText('re_1')).toBeTruthy();
    expect(panel.getByRole('button', { name: 'Refund…' })).toBeTruthy();
  });

  it('refunds part of a payment through a confirmation and step-up', async () => {
    http.post.mockResolvedValue({
      changed: true,
      item: refund({ id: 'r3', status: 'pending', amountMinor: 150, reasonCode: 'duplicate' }),
    });
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    await user.click(await panel.findByRole('button', { name: 'Refund…' }));
    let dialog = await fillPartial(user, '30');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    expect(
      dialog.getByText(
        'Enter an amount above zero and at most $29.99, with no more than 2 decimal places.',
      ),
    ).toBeTruthy();
    await user.clear(dialog.getByLabelText('Amount in USD (at most $29.99)'));
    await user.type(dialog.getByLabelText('Amount in USD (at most $29.99)'), '1.5');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Confirm the refund')).toBeTruthy();
    expect(dialog.getByText('$1.50')).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Refund' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, body] = http.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/admin/billing/payments/p1/refunds');
    expect(body).toEqual({
      amountMinor: 150,
      reasonCode: 'duplicate',
      reason: 'Customer asked',
      requestKey: expect.stringMatching(UUID),
    });
    expect(stepUp.calls).toBe(1);
    expect(
      await screen.findByText('Refund requested. It stays pending until Stripe confirms it.'),
    ).toBeTruthy();
    expect(await panel.findByText('Pending at Stripe')).toBeTruthy();
  });

  it('a full refund leaves the amount to the server', async () => {
    http.post.mockResolvedValue({ changed: false, item: refund({ id: 'r4', status: 'pending' }) });
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    await user.click(await panel.findByRole('button', { name: 'Refund…' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(
      dialog.getByLabelText('Reason (kept in the audit log, never sent to Stripe)'),
      'Goodwill',
    );
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    await user.click(await dialog.findByRole('button', { name: 'Refund' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/admin/billing/payments/p1/refunds', {
        reasonCode: 'requested_by_customer',
        reason: 'Goodwill',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    expect(
      await screen.findByText('This request was already recorded; nothing new happened.'),
    ).toBeTruthy();
  });

  it('retries after an outage with the same body and request key', async () => {
    http.post
      .mockRejectedValueOnce(new ApiError('PAYMENT_UNAVAILABLE', 'down', 503, undefined, {}))
      .mockResolvedValueOnce({ changed: true, item: refund({ id: 'r5', status: 'pending' }) });
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    await user.click(await panel.findByRole('button', { name: 'Refund…' }));
    const dialog = await fillPartial(user, '2');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    await user.click(await dialog.findByRole('button', { name: 'Refund' }));
    expect(
      await dialog.findByText(
        'Stripe could not be reached or did not answer. The amount stays held; retry to send the same request again.',
      ),
    ).toBeTruthy();
    expect(dialog.queryByRole('button', { name: 'Back' })).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Retry the same request' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    const [first, second] = http.post.mock.calls as [string, Record<string, unknown>][];
    expect(second![1]).toEqual(first![1]);
    expect(first![1]).toMatchObject({ amountMinor: 200, requestKey: expect.stringMatching(UUID) });
    expect(
      await screen.findByText('Refund requested. It stays pending until Stripe confirms it.'),
    ).toBeTruthy();
  });

  it('keeps a held attempt after the dialog is closed and offers to retry it', async () => {
    http.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    await user.click(await panel.findByRole('button', { name: 'Refund…' }));
    const dialog = await fillPartial(user, '3');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    await user.click(await dialog.findByRole('button', { name: 'Refund' }));
    await dialog.findByRole('button', { name: 'Retry the same request' });
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    http.post.mockResolvedValueOnce({ changed: true, item: refund({ id: 'r6' }) });
    await user.click(await panel.findByRole('button', { name: 'Retry the held refund…' }));
    const again = within(await screen.findByRole('dialog'));
    await user.click(again.getByRole('button', { name: 'Retry the same request' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    const [first, second] = http.post.mock.calls as [string, Record<string, unknown>][];
    expect(second![1]).toEqual(first![1]);
  });

  it('shows a refusal by its reason and uses a fresh key for the corrected attempt', async () => {
    http.post
      .mockRejectedValueOnce(
        new ApiError('ADMIN_REFUND_REFUSED', 'no', 409, undefined, {
          reason: 'exceeds_refundable',
        }),
      )
      .mockResolvedValueOnce({ changed: true, item: refund({ id: 'r7', status: 'pending' }) });
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    await user.click(await panel.findByRole('button', { name: 'Refund…' }));
    const dialog = await fillPartial(user, '20');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    await user.click(await dialog.findByRole('button', { name: 'Refund' }));
    expect(
      await dialog.findByText(
        'That is more than what is still refundable. Reload the refunds and try a smaller amount.',
      ),
    ).toBeTruthy();
    const amount = dialog.getByLabelText('Amount in USD (at most $29.99)');
    await user.clear(amount);
    await user.type(amount, '5');
    await user.click(dialog.getByRole('button', { name: 'Review' }));
    await user.click(await dialog.findByRole('button', { name: 'Refund' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    const [first, second] = http.post.mock.calls as [string, Record<string, unknown>][];
    expect(second![1]).toMatchObject({ amountMinor: 500 });
    expect(second![1].requestKey).not.toBe(first![1].requestKey);
  });

  it('explains why a Zarinpal payment has no refund button', async () => {
    renderPage();
    const user = userEvent.setup();
    await within(paymentsSection()).findByText('$39.99');
    const buttons = within(paymentsSection()).getAllByRole('button', { name: 'Refunds' });
    await user.click(buttons[1]!);
    const panels = await within(paymentsSection()).findAllByTestId('payment-refunds');
    const panel = within(panels[0]!);
    expect(await panel.findByText(/Zarinpal has no refund API/)).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Refund…' })).toBeNull();
  });

  it('without payments.refund: history only, no refund button', async () => {
    session.permissions = ['payments.read'];
    renderPage();
    const user = userEvent.setup();
    const panel = await openStripeRefunds(user);
    expect(await panel.findByText('re_1')).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Refund…' })).toBeNull();
    expect(panel.queryByText(/Zarinpal has no refund API/)).toBeNull();
  });

  it('without payments.read: no refunds at all', async () => {
    session.permissions = ['plans.read'];
    renderPage();
    await waitFor(() => expect(http.get).toHaveBeenCalled());
    expect(screen.queryByText('Recent refunds')).toBeNull();
    expect(http.get).not.toHaveBeenCalledWith('/admin/billing/refunds', { limit: 50 });
  });

  it('renders in Persian (fa)', async () => {
    renderPage('fa');
    expect(await screen.findByText('بازپرداخت‌های اخیر')).toBeTruthy();
    expect(await screen.findByText('۱ بازپرداخت نیاز به بررسی دارد.')).toBeTruthy();
  });
});

describe('refund helpers', () => {
  it('majorToMinor converts exactly, with the currency decimals', () => {
    expect(majorToMinor('12.5', 'USD')).toBe(1250);
    expect(majorToMinor(' 0.01 ', 'USD')).toBe(1);
    expect(majorToMinor('0.29', 'USD')).toBe(29);
    expect(majorToMinor('1.005', 'USD')).toBeUndefined();
    expect(majorToMinor('0', 'USD')).toBeUndefined();
    expect(majorToMinor('-1', 'USD')).toBeUndefined();
    expect(majorToMinor('1e3', 'USD')).toBeUndefined();
    expect(majorToMinor('1,000', 'USD')).toBeUndefined();
    expect(majorToMinor('۱۲٫۵', 'USD')).toBe(1250);
    expect(majorToMinor('50000', 'IRR')).toBe(50000);
    expect(majorToMinor('1.5', 'IRR')).toBeUndefined();
  });

  it('refundableMinor: payment minus the larger of refunded and held refunds', () => {
    expect(refundableMinor(payment, [])).toBe(2999);
    expect(
      refundableMinor(payment, [succeeded, refund({ status: 'pending', amountMinor: 999 })]),
    ).toBe(2000);
    expect(refundableMinor(payment, [succeeded, failed])).toBe(2999);
    expect(refundableMinor({ ...payment, status: 'refunded' }, [])).toBe(0);
  });

  it('validRefundReason: 3–200 characters on one line', () => {
    expect(validRefundReason('Customer asked')).toBe(true);
    expect(validRefundReason('ok')).toBe(false);
    expect(validRefundReason('two\nlines')).toBe(false);
  });

  it('refundErrorKey: refusal reasons and outages', () => {
    const refused = (reason: unknown) =>
      new ApiError('ADMIN_REFUND_REFUSED', 'x', 409, undefined, { reason });
    expect(refundErrorKey(refused('provider_not_supported'))).toBe(
      'refused.provider_not_supported',
    );
    expect(refundErrorKey(refused('something_new'))).toBeNull();
    expect(refundErrorKey(new ApiError('PAYMENT_UNAVAILABLE', 'x', 503))).toBe('outage');
    expect(refundErrorKey(new ApiError('TIMEOUT', 'x'))).toBe('outage');
    expect(refundErrorKey(new ApiError('VALIDATION_FAILED', 'x', 400))).toBeNull();
  });
});
