// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { DashboardHealth, DashboardOverview, DashboardPeriod } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { Dashboard } from './dashboard';

// P10-06 part 2: the owner dashboard renders the server's aggregates — money per currency from
// minor units, rates with their counts, explicit "not available" — with loading, empty and error
// states, in en and fa.

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));

const unavailable = { status: 'unavailable', reason: 'no_source' } as const;

const overview: DashboardOverview = {
  definitionsVersion: 1,
  generatedAt: '2026-12-12T10:00:00.000Z',
  users: { total: 1234, pendingDeletion: 2, active: { dau: 40, wau: 210, mau: 800 } },
  subscriptions: {
    byStatus: { active: 50, trial: 4, past_due: 1, grace: 2 },
    paying: 47,
    unpaid: 3,
  },
  revenue: {
    byCurrency: [
      {
        currency: 'IRR',
        recurringSubscribers: 5,
        mrrMinor: '12083333',
        arrMinor: '145000000',
        lifetimeCustomers: 2,
        unknownIntervalSubscribers: 0,
      },
      {
        currency: 'USD',
        recurringSubscribers: 40,
        mrrMinor: '2330',
        arrMinor: '27962',
        lifetimeCustomers: 0,
        unknownIntervalSubscribers: 1,
      },
    ],
  },
  unavailable: { acquisitionChannels: unavailable, onboardingCompletion: unavailable },
};

const period: DashboardPeriod = {
  definitionsVersion: 1,
  generatedAt: '2026-12-12T10:00:00.000Z',
  period: {
    from: '2026-11-13',
    to: '2026-12-12',
    startsAt: '2026-11-13T00:00:00.000Z',
    endsAt: '2026-12-12T10:00:00.000Z',
  },
  registrations: { total: 3, daily: [{ day: '2026-11-13', count: 3 }] },
  churn: {
    status: 'ok',
    numerator: 1,
    denominator: 3,
    rate: 0.3333,
    subscribersAtStart: 3,
    subscribersAtEnd: 3,
  },
  conversion: {
    status: 'unavailable',
    reason: 'no_denominator',
    numerator: 0,
    denominator: 0,
    newPayingCustomers: 0,
  },
  payments: {
    successRate: { status: 'ok', numerator: 1, denominator: 3, rate: 0.3333 },
    pending: 1,
    byProvider: [
      {
        provider: 'stripe',
        successRate: { status: 'ok', numerator: 1, denominator: 2, rate: 0.5 },
        pending: 1,
      },
    ],
    paidMinor: [{ currency: 'USD', amountMinor: '499' }],
    refundedMinor: [],
  },
  ai: {
    requests: 4,
    succeeded: 2,
    failed: 1,
    blocked: 1,
    users: 3,
    inputTokens: '210',
    outputTokens: '100',
    totalTokens: '310',
    costMicros: [{ currency: 'USD', amountMicros: '2000' }],
    errorRate: { status: 'ok', numerator: 1, denominator: 3, rate: 0.3333 },
    providers: ['fake'],
  },
};

const health: DashboardHealth = {
  generatedAt: '2026-12-12T10:00:00.000Z',
  database: 'up',
  redis: 'down',
  webhookBacklog: 0,
  webhookDeadLast7Days: 2,
  paymentsPendingOverOneHour: null,
};

function respond(overrides: Partial<Record<string, unknown>> = {}) {
  http.get.mockImplementation(async (path: string) => {
    if (path in overrides) {
      const value = overrides[path];
      if (value instanceof Error) throw value;
      return value;
    }
    if (path === '/admin/dashboard/overview') return overview;
    if (path === '/admin/dashboard/period') return period;
    if (path === '/admin/dashboard/health') return health;
    throw new Error(path);
  });
}

function renderWith(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <Dashboard />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  http.get.mockReset();
});
afterEach(cleanup);

describe('<Dashboard>', () => {
  it('shows users, revenue per currency, period metrics, AI and health in en', async () => {
    respond();
    renderWith();
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0); // loading
    expect(await screen.findByText('1,234')).toBeTruthy();

    const usd = await screen.findByTestId('revenue-USD');
    expect(within(usd).getByText('$23.30')).toBeTruthy();
    expect(within(usd).getByText('$279.62')).toBeTruthy();
    expect(within(usd).getByText(/1 subscriber without a recorded interval/)).toBeTruthy();
    const irr = screen.getByTestId('revenue-IRR');
    expect(within(irr).getByText(/12,083,333/)).toBeTruthy();

    // Churn with its counts; conversion unavailable with the reason — never 0 %.
    expect(await screen.findByText('1 of 3 subscribers at the start left')).toBeTruthy();
    const conversion = screen.getByText('Free → paid conversion').closest('div')!;
    expect(within(conversion).getByText('Not available')).toBeTruthy();
    expect(within(conversion).getByText('No data in this period')).toBeTruthy();

    expect(screen.getByText('$0.002')).toBeTruthy();
    expect(screen.getByText(/costs are nominal/)).toBeTruthy();
    expect(screen.getByText('Down')).toBeTruthy();
    expect(screen.getByText('Unknown')).toBeTruthy();
    expect(screen.getByText(/Onboarding completion/)).toBeTruthy();

    // The default period is the 30 UTC days ending today.
    const call = http.get.mock.calls.find(([path]) => path === '/admin/dashboard/period');
    const query = call?.[1] as { from: string; to: string };
    expect(query.to).toBe(new Date().toISOString().slice(0, 10));
  });

  it('asks for another period when the choice changes', async () => {
    respond();
    const user = userEvent.setup();
    renderWith();
    await screen.findByText('1,234');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Period shown' }), '7');
    await waitFor(() => {
      const calls = http.get.mock.calls.filter(([path]) => path === '/admin/dashboard/period');
      const last = calls.at(-1)?.[1] as { from: string; to: string };
      const days = (Date.parse(last.to) - Date.parse(last.from)) / 86_400_000 + 1;
      expect(days).toBe(7);
    });
  });

  it('shows empty states and a section error with retry, the rest still loads', async () => {
    respond({
      '/admin/dashboard/overview': {
        ...overview,
        revenue: { byCurrency: [] },
      },
      '/admin/dashboard/health': new ApiError('ADMIN_PERMISSION_DENIED', 'x', 403),
      '/admin/dashboard/period': {
        ...period,
        ai: { ...period.ai, requests: 0, succeeded: 0, failed: 0, blocked: 0, providers: [] },
      },
    });
    const user = userEvent.setup();
    renderWith();
    expect(await screen.findByText('No paying subscribers yet.')).toBeTruthy();
    expect(await screen.findByText('No AI requests in this period.')).toBeTruthy();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    respond();
    await user.click(retry);
    expect(await screen.findByText('Down')).toBeTruthy();
  });

  it('renders Persian digits and money in fa', async () => {
    respond();
    renderWith('fa');
    expect(await screen.findByText('۱٬۲۳۴')).toBeTruthy();
    const irr = await screen.findByTestId('revenue-IRR');
    expect(irr.textContent).toContain('۱۲٬۰۸۳٬۳۳۳');
    expect(screen.getByTestId('revenue-USD').textContent).toContain('۲۳٫۳۰');
    expect(await screen.findByText('ریزش مشترکان')).toBeTruthy();
  });
});
