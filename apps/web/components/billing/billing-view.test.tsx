// @vitest-environment jsdom
import type {
  AccountPlan,
  BillingPaymentView,
  CheckoutOptions,
  PlanAssignmentView,
  PlanCatalog,
} from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { BillingView } from './billing-view';

// Backlog P9-08 part 2 (ADR-0100): the billing page shows the plan and its state, prices from the
// server, starts a checkout without an amount and follows the provider URL, polls the payment
// after the return (the `?payment=` value is never trusted), cancels / resumes, lists history,
// and hides or disables buying while payments are off.

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));
const nav = vi.hoisted(() => ({ query: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.query) }));
vi.mock('@/lib/i18n/navigation', () => ({ useRouter: () => ({ replace: nav.replace }) }));
const go = vi.hoisted(() => ({ goToProvider: vi.fn() }));
vi.mock('@/lib/billing/navigate', () => go);
const system = vi.hoisted(() => ({ payments: true }));
vi.mock('@/components/system/system-status-provider', () => ({
  useSystemStatus: () => ({
    status: { modules: { payments: system.payments }, maintenance: { active: false } },
    refresh: () => undefined,
    refreshing: false,
  }),
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAYMENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

const catalog: PlanCatalog = {
  plans: [
    { key: 'free', names: { en: 'Free', fa: 'رایگان' }, version: 1, entitlements: [], prices: [] },
    {
      key: 'pro',
      names: { en: 'Pro', fa: 'حرفه‌ای' },
      version: 1,
      entitlements: [],
      prices: [
        { currency: 'USD', amountMinor: 499, interval: 'month' },
        { currency: 'USD', amountMinor: 3999, interval: 'year' },
        { currency: 'IRR', amountMinor: 3_000_000, interval: 'month' },
      ],
    },
  ],
};
const freeAccount: AccountPlan = {
  plan: { key: 'free', names: { en: 'Free', fa: 'رایگان' }, version: 1 },
  assignment: null,
  entitlements: [],
  usage: { activeHabits: 1, activeGoals: 0 },
};
const proAccount = (over: Partial<PlanAssignmentView>): AccountPlan => ({
  plan: { key: 'pro', names: { en: 'Pro', fa: 'حرفه‌ای' }, version: 1 },
  assignment: {
    status: 'active',
    source: 'future_provider',
    startsAt: '2026-12-01T00:00:00.000Z',
    endsAt: '2099-01-01T00:00:00.000Z',
    renewal: 'manual',
    graceEndsAt: null,
    ...over,
  },
  entitlements: [],
  usage: { activeHabits: 1, activeGoals: 0 },
});
const payment = (over: Partial<BillingPaymentView>): BillingPaymentView => ({
  id: PAYMENT_ID,
  provider: 'zarinpal',
  purpose: 'initial',
  planKey: 'pro',
  status: 'succeeded',
  amountMinor: 2_700_000,
  refundedMinor: 0,
  currency: 'IRR',
  discountMinor: 300_000,
  couponCode: 'WELCOME10',
  periodEndsAt: '2027-01-15T00:00:00.000Z',
  createdAt: '2026-12-15T00:00:00.000Z',
  settledAt: '2026-12-15T00:01:00.000Z',
  ...over,
});

let account: AccountPlan;
let options: CheckoutOptions;
let history: BillingPaymentView[];
let single: BillingPaymentView;

function renderView(locale: Locale = 'en') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <BillingView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  nav.query = '';
  system.payments = true;
  account = freeAccount;
  options = { currencies: ['IRR', 'USD'], autoRenewal: [] };
  history = [];
  single = payment({});
  sessionStorage.clear();
  http.get.mockImplementation((path: string) => {
    switch (path) {
      case '/account/plan':
        return Promise.resolve(account);
      case '/plans':
        return Promise.resolve(catalog);
      case '/billing/checkout/options':
        return Promise.resolve(options);
      case '/billing/payments':
        return Promise.resolve({ payments: history });
      case `/billing/payments/${PAYMENT_ID}`:
        return Promise.resolve(single);
      default:
        return Promise.resolve({});
    }
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BillingView', () => {
  it('free plan: server prices, checkout without an amount, then the provider page', async () => {
    http.post.mockResolvedValue({
      paymentId: PAYMENT_ID,
      provider: 'fake',
      redirectUrl: 'https://payments.fake.invalid/checkout/abc',
      purpose: 'initial',
      renewal: 'manual',
      amountMinor: 499,
      currency: 'USD',
      expiresAt: null,
    });
    renderView();
    expect(await screen.findByText(/You're on the free plan/)).toBeTruthy();
    expect(await screen.findByText('$4.99 per month')).toBeTruthy();
    expect(screen.getByText('$39.99 per year')).toBeTruthy();
    expect(screen.getByText('No payments yet')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Pro, \$4\.99 per month/ }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]).toEqual([
      '/billing/checkout',
      {
        planKey: 'pro',
        interval: 'month',
        currency: 'USD',
        checkoutKey: expect.stringMatching(UUID),
      },
    ]);
    await waitFor(() =>
      expect(go.goToProvider).toHaveBeenCalledWith('https://payments.fake.invalid/checkout/abc'),
    );
    expect(sessionStorage.getItem('habit.billing.pendingPayment')).toBe(PAYMENT_ID);
  });

  it('switches currency without mixing, and sends a normalised coupon', async () => {
    http.post.mockResolvedValue({
      paymentId: PAYMENT_ID,
      provider: 'zarinpal',
      redirectUrl: 'https://sandbox.zarinpal.com/pg/StartPay/A1',
      purpose: 'initial',
      renewal: 'manual',
      amountMinor: 2_700_000,
      currency: 'IRR',
      expiresAt: null,
    });
    renderView();
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByLabelText('Currency'), 'IRR');
    expect(screen.getByText('300,000 Toman per month')).toBeTruthy();
    expect(screen.queryByText(/\$4\.99/)).toBeNull();
    await user.type(screen.getByLabelText('Coupon code (optional)'), 'no');
    await user.click(screen.getByRole('button', { name: /300,000 Toman per month/ }));
    expect(await screen.findByText(/4 to 32 letters or digits/)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('Coupon code (optional)'));
    await user.type(screen.getByLabelText('Coupon code (optional)'), 'welcome-10');
    await user.click(screen.getByRole('button', { name: /300,000 Toman per month/ }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/billing/checkout', {
        planKey: 'pro',
        interval: 'month',
        currency: 'IRR',
        couponCode: 'WELCOME10',
        checkoutKey: expect.stringMatching(UUID),
      }),
    );
  });

  it('shows a refusal reason from the server', async () => {
    http.post.mockRejectedValue(
      new ApiError('CHECKOUT_NOT_ALLOWED', 'refused', {
        status: 409,
        details: { reason: 'currency_mismatch' },
      }),
    );
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Pro, \$4\.99 per month/ }));
    expect(await screen.findByText(/same currency as your last payment/)).toBeTruthy();
    expect(go.goToProvider).not.toHaveBeenCalled();
  });

  it('payments module off: no options request and no buying', async () => {
    system.payments = false;
    renderView();
    expect(await screen.findByText(/Payments aren't available right now/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Continue to payment/ })).toBeNull();
    expect(http.get).not.toHaveBeenCalledWith('/billing/checkout/options', expect.anything());
  });

  it('no open gateway: prices shown, buttons disabled', async () => {
    options = { currencies: [], autoRenewal: [] };
    renderView();
    expect(await screen.findByText(/Payments aren't available right now/)).toBeTruthy();
    const button = await screen.findByRole('button', { name: /Pro, \$4\.99 per month/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('no offered price: an empty state', async () => {
    http.get.mockImplementation((path: string) =>
      Promise.resolve(
        path === '/plans'
          ? { plans: [{ ...catalog.plans[1], prices: [] }] }
          : path === '/account/plan'
            ? account
            : path === '/billing/payments'
              ? { payments: [] }
              : path === '/billing/checkout/options'
                ? options
                : {},
      ),
    );
    renderView();
    expect(await screen.findByText("Paid plans aren't on sale yet")).toBeTruthy();
  });

  it('active subscription: cancel after confirming', async () => {
    account = proAccount({});
    http.post.mockResolvedValue(undefined);
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cancel subscription' }));
    expect(screen.getByText(/Your plan stays until/)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Yes, cancel' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledWith('/billing/subscription/cancel'));
    expect(await screen.findByText(/Subscription canceled/)).toBeTruthy();
  });

  it('canceled subscription: resume, and buying is hinted away', async () => {
    account = proAccount({ status: 'canceled' });
    http.post.mockResolvedValue(undefined);
    renderView();
    expect(await screen.findByText(/Resume it to keep it/)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Resume subscription' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledWith('/billing/subscription/resume'));
    expect(await screen.findByText('Subscription resumed.')).toBeTruthy();
  });

  it('past due: an alert with the date the plan is lost', async () => {
    account = proAccount({ status: 'past_due', graceEndsAt: '2099-01-08T00:00:00.000Z' });
    renderView();
    expect(await screen.findByText(/last payment didn't go through/)).toBeTruthy();
    expect(screen.getByText(/Keep your plan by paying before/)).toBeTruthy();
  });

  it('auto renewal: the portal opens on the provider page', async () => {
    account = proAccount({ renewal: 'auto' });
    http.post.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/x' });
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Manage billing' }));
    await waitFor(() =>
      expect(go.goToProvider).toHaveBeenCalledWith('https://billing.stripe.com/p/session/x'),
    );
    expect(http.post).toHaveBeenCalledWith('/billing/portal');
  });

  it('return: the server status wins over ?payment=succeeded', async () => {
    nav.query = 'payment=succeeded';
    sessionStorage.setItem('habit.billing.pendingPayment', PAYMENT_ID);
    single = payment({ status: 'declined' });
    renderView();
    expect(await screen.findByText(/The payment didn't go through/)).toBeTruthy();
    expect(screen.queryByText(/Payment confirmed/)).toBeNull();
    expect(http.get).toHaveBeenCalledWith(`/billing/payments/${PAYMENT_ID}`, expect.anything());
    await waitFor(() => expect(sessionStorage.getItem('habit.billing.pendingPayment')).toBeNull());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(nav.replace).toHaveBeenCalledWith('/settings/billing');
  });

  it('return: pending keeps checking; succeeded confirms', async () => {
    nav.query = 'payment=failed';
    sessionStorage.setItem('habit.billing.pendingPayment', PAYMENT_ID);
    single = payment({ status: 'pending' });
    const first = renderView();
    expect(await screen.findByText(/Checking your payment/)).toBeTruthy();
    first.unmount();
    single = payment({ status: 'succeeded' });
    renderView();
    expect(await screen.findByText(/Payment confirmed/)).toBeTruthy();
  });

  it('return without a stored id falls back to the newest payment', async () => {
    nav.query = 'payment=pending';
    history = [payment({})];
    renderView();
    expect(await screen.findByText(/Payment confirmed/)).toBeTruthy();
  });

  it('history lists payments with coupon and reference', async () => {
    history = [payment({})];
    renderView();
    expect(await screen.findByText('270,000 Toman')).toBeTruthy();
    expect(screen.getByText(/Coupon .*WELCOME10.*: 30,000 Toman off/)).toBeTruthy();
    expect(screen.getByText(new RegExp(PAYMENT_ID))).toBeTruthy();
  });

  it('a load error shows a retry', async () => {
    http.get.mockImplementation((path: string) =>
      path === '/account/plan'
        ? Promise.reject(new ApiError('NETWORK_ERROR', 'offline'))
        : Promise.resolve(
            path === '/plans' ? catalog : path === '/billing/payments' ? { payments: [] } : options,
          ),
    );
    renderView();
    expect(
      (await screen.findAllByRole('button', { name: /Try again|Retry/ })).length,
    ).toBeGreaterThan(0);
  });

  it('renders in Persian: Toman with Persian digits, IRR first', async () => {
    renderView('fa');
    expect(await screen.findByRole('heading', { name: 'اشتراک شما' })).toBeTruthy();
    expect(await screen.findByText('ماهانه ۳۰۰٬۰۰۰ تومان')).toBeTruthy();
  });
});
