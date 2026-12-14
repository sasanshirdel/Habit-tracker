// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type {
  BillingAccount,
  BillingGateway,
  BillingPlan,
  BillingReconciliation,
} from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { BillingAdmin, grantDaysOf, lookupQuery, validReason } from './billing-admin';

// P10-08 part 1 (ADR-0092): the Billing page shows each part only with its read permission,
// switches gateways (on/off only, never a credential) and grants / revokes a plan through step-up
// with a reason and a per-attempt request key.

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

const USER = '0190f0e8-0000-7000-8000-0000000000aa';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const gateways: BillingGateway[] = [
  {
    provider: 'zarinpal',
    configured: true,
    mode: 'sandbox',
    currencies: ['IRR'],
    enabled: true,
    open: true,
    updatedAt: null,
  },
  {
    provider: 'stripe',
    configured: false,
    mode: null,
    currencies: [],
    enabled: true,
    open: false,
    updatedAt: null,
  },
];

const plans: BillingPlan[] = [
  {
    key: 'pro',
    names: { en: 'Pro', fa: 'حرفه‌ای' },
    active: true,
    versions: [
      {
        id: 'v1',
        version: 1,
        status: 'published',
        publishedAt: '2026-12-01T00:00:00.000Z',
        retiredAt: null,
        entitlements: [],
        prices: [
          {
            currency: 'USD',
            amountMinor: 499,
            interval: 'month',
            active: true,
            placeholder: false,
          },
        ],
        liveSubscriptions: 3,
      },
    ],
  },
];

// Part 2 (ADR-0095): payments.read also shows the operations views.
const reconciliation: BillingReconciliation = {
  asOf: '2026-12-14T10:00:00.000Z',
  schedule: '33 * * * *',
  policy: { maxChecks: 10, pendingAfterMinutes: 15, webhookRetentionDays: 90 },
  payments: {
    pending: 0,
    dueForCheck: 0,
    unreconciled: 0,
    oldestPendingAt: null,
    failedLast7Days: 0,
  },
  webhooks: { stuck: 0, failed: 0, dead: 0, received: 0 },
};

const freeAccount: BillingAccount = {
  userId: USER,
  current: null,
  providerSubscriptionLive: false,
  subscriptions: [],
  events: [],
  payments: [],
};

const grantedAccount: BillingAccount = {
  ...freeAccount,
  current: {
    id: 'a1',
    userId: USER,
    planKey: 'pro',
    planVersion: 1,
    status: 'active',
    source: 'admin',
    renewal: 'manual',
    startsAt: '2026-12-12T10:00:00.000Z',
    endsAt: '2027-01-11T10:00:00.000Z',
    graceEndsAt: null,
    updatedAt: '2026-12-12T10:00:00.000Z',
  },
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

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = [
    'plans.read',
    'subscriptions.read',
    'subscriptions.adjust',
    'payments.read',
  ];
  http.get.mockImplementation((path: string) => {
    if (path.endsWith('/gateways')) return Promise.resolve({ items: gateways });
    if (path.endsWith('/plans')) return Promise.resolve({ items: plans });
    if (path.endsWith('/users/lookup')) return Promise.resolve(freeAccount);
    if (path.endsWith('/operations/reconciliation')) return Promise.resolve(reconciliation);
    return Promise.resolve({ items: [], nextCursor: null });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BillingAdmin', () => {
  it('Billing Admin: gateways are read-only, plans show prices in minor units, never a secret', async () => {
    const { container } = renderPage();
    const zarinpal = await screen.findByRole('switch', { name: 'zarinpal' });
    expect((zarinpal as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Configured (sandbox) · IRR')).toBeTruthy();
    expect(screen.getByText('Not configured on the server')).toBeTruthy();
    expect(await screen.findByText(/\$4\.99/)).toBeTruthy();
    expect(screen.getByText(/Prices of a published plan version never change/)).toBeTruthy();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.textContent?.toLowerCase()).not.toMatch(/api key|secret key|merchant id/);
  });

  it('Owner / Super Admin switch a gateway through step-up', async () => {
    session.permissions = ['payments.read', 'payments.providers.write'];
    http.put.mockResolvedValue({ ...gateways[0], enabled: false, open: false });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'zarinpal' }));
    await waitFor(() =>
      expect(http.put).toHaveBeenCalledWith('/admin/billing/gateways/zarinpal', {
        enabled: false,
      }),
    );
    expect(stepUp.calls).toBe(1);
    expect(screen.getByRole('switch', { name: 'zarinpal' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    // Only the gateways part: no account, plans or payment lists without their permissions.
    expect(screen.queryByText('One account')).toBeNull();
    expect(screen.queryByText('Plans and prices')).toBeNull();
  });

  it('an analyst (plans.read) sees plans only', async () => {
    session.permissions = ['dashboard.read', 'plans.read'];
    renderPage();
    expect(await screen.findByText('Plans and prices')).toBeTruthy();
    expect(screen.queryByText('Payment gateways')).toBeNull();
    expect(screen.queryByText('One account')).toBeNull();
    expect(screen.queryByText('Recent payments')).toBeNull();
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('looks up an account and grants a plan with a reason, through step-up', async () => {
    http.post.mockResolvedValue(grantedAccount);
    renderPage();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Account id or e-mail'), 'Someone@Example.test');
    await user.click(screen.getByRole('button', { name: 'Look up' }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith('/admin/billing/users/lookup', {
        email: 'Someone@Example.test',
      }),
    );
    expect(await screen.findByText('Free plan (no subscription)')).toBeTruthy();

    // Without a reason nothing is sent.
    await user.click(screen.getByRole('button', { name: 'Grant plan' }));
    expect(screen.getByText('Enter a reason of 3 to 200 characters.')).toBeTruthy();
    await user.clear(screen.getByLabelText('Days (1–366)'));
    await user.type(screen.getByLabelText('Days (1–366)'), '400');
    await user.type(screen.getByLabelText('Reason (shown in the audit log)'), 'Goodwill');
    await user.click(screen.getByRole('button', { name: 'Grant plan' }));
    expect(screen.getByText('Enter a whole number of days from 1 to 366.')).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText('Days (1–366)'));
    await user.type(screen.getByLabelText('Days (1–366)'), '14');
    await user.click(screen.getByRole('button', { name: 'Grant plan' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, body] = http.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`/admin/billing/users/${USER}/plan/grant`);
    expect(body).toMatchObject({ planKey: 'pro', days: 14, reason: 'Goodwill' });
    expect(body.requestKey).toMatch(UUID);
    expect(stepUp.calls).toBe(1);
    expect(await screen.findByRole('button', { name: 'Revoke plan' })).toBeTruthy();
  });

  it('revokes an admin-granted plan only after a confirmation', async () => {
    http.get.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith('/users/lookup')
          ? grantedAccount
          : path.endsWith('/gateways')
            ? { items: gateways }
            : path.endsWith('/plans')
              ? { items: plans }
              : path.endsWith('/operations/reconciliation')
                ? reconciliation
                : { items: [], nextCursor: null },
      ),
    );
    http.post.mockResolvedValue(freeAccount);
    renderPage();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Account id or e-mail'), USER);
    await user.click(screen.getByRole('button', { name: 'Look up' }));
    await user.type(await screen.findByLabelText('Reason (shown in the audit log)'), 'Mistake');
    await user.click(screen.getByRole('button', { name: 'Revoke plan' }));
    expect(http.post).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/admin/billing/users/${USER}/plan/revoke`, {
        reason: 'Mistake',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    expect(await screen.findByText('Free plan (no subscription)')).toBeTruthy();
  });

  it('shows a refusal from the API as a localized message', async () => {
    http.post.mockRejectedValue(new ApiError('ADMIN_PLAN_CHANGE_REFUSED', 'refused', 409));
    renderPage();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Account id or e-mail'), USER);
    await user.click(screen.getByRole('button', { name: 'Look up' }));
    await user.type(await screen.findByLabelText('Reason (shown in the audit log)'), 'Goodwill');
    await user.click(screen.getByRole('button', { name: 'Grant plan' }));
    expect(
      await screen.findByText('This plan change isn’t possible for the account right now.'),
    ).toBeTruthy();
  });

  it('renders in Persian (fa) with the same structure', async () => {
    renderPage('fa');
    expect(await screen.findByText('درگاه‌های پرداخت')).toBeTruthy();
    expect(screen.getByText('طرح‌ها و قیمت‌ها')).toBeTruthy();
    expect(screen.getByLabelText('شناسه یا ایمیل حساب')).toBeTruthy();
  });
});

describe('billing form helpers', () => {
  it('lookupQuery: a UUID is an id, a full address an e-mail, anything else nothing', () => {
    expect(lookupQuery(` ${USER.toUpperCase()} `)).toEqual({ userId: USER });
    expect(lookupQuery('a@b.c')).toEqual({ email: 'a@b.c' });
    expect(lookupQuery('ali')).toBeNull();
  });
  it('grantDaysOf: whole days 1–366', () => {
    expect(grantDaysOf('30')).toBe(30);
    expect(grantDaysOf('0')).toBeUndefined();
    expect(grantDaysOf('367')).toBeUndefined();
    expect(grantDaysOf('1.5')).toBeUndefined();
  });
  it('validReason: 3–200 characters after trimming', () => {
    expect(validReason('  ok ')).toBe(false);
    expect(validReason('yes')).toBe(true);
    expect(validReason('x'.repeat(201))).toBe(false);
  });
});
