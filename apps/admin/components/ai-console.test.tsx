// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiConsoleConfig, AiConsolePrompt, AiConsoleUsage, AiCounts } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { AiConsole, configBody, draftOf, overrideOf } from './ai-console';

// P10-09 part 1 (ADR-0096): the AI page shows the provider (key configured yes / no only), the
// settings in force, plan quotas, usage aggregates and prompt versions; with `ai.config.write` it
// saves the whole override set with a reason, a per-attempt request key and step-up, and activates
// a prompt version; without it nothing can be changed; per-account usage needs `users.read`.

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));
vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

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
const value = (effective: number, override: number | null = null) => ({
  effective,
  environment: override === null ? effective : 50,
  override,
});

const config: AiConsoleConfig = {
  provider: {
    id: 'fake',
    configured: true,
    apiKeyConfigured: true,
    adminEnabled: true,
    enabled: true,
  },
  model: {
    effective: 'fake-1',
    environment: 'fake-1',
    override: null,
    options: ['fake-1', 'fake-2'],
  },
  limits: {
    dailyRequests: value(50),
    dailyTokens: value(100_000),
    monthlyRequests: value(1_000),
    monthlyTokens: value(1_000_000),
  },
  ratePerMinute: value(10),
  budgetMonthlyMicros: { effective: null, environment: null, override: null },
  currency: 'USD',
  planQuotas: [{ planKey: 'free', version: 1, monthlyRequests: 1000, monthlyTokens: null }],
  killSwitch: { module: 'ai_coach', enabled: true },
  updatedAt: null,
};

const counts = (requests: number): AiCounts => ({
  requests,
  succeeded: requests - 1,
  failed: 1,
  blocked: 0,
  contentRefused: 0,
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cost: [{ currency: 'USD', micros: 1234 }],
});

const usage: AiConsoleUsage = {
  days: 30,
  from: '2027-01-01',
  to: '2027-01-30',
  totals: { ...counts(7), users: 3 },
  daily: [{ day: '2027-01-30', ...counts(7) }],
  models: [{ provider: 'fake', model: 'fake-1', ...counts(7) }],
  features: [{ feature: 'coach_chat', ...counts(7) }],
  errors: [{ code: 'AI_TIMEOUT', count: 1 }],
};

const prompt: AiConsolePrompt = {
  key: 'coach.chat',
  activeVersion: 2,
  versions: [
    {
      version: 1,
      active: false,
      outputSchema: null,
      modelHint: null,
      templateLength: 120,
      createdAt: '2027-01-01T10:00:00.000Z',
    },
    {
      version: 2,
      active: true,
      outputSchema: null,
      modelHint: null,
      templateLength: 140,
      createdAt: '2027-01-02T10:00:00.000Z',
    },
  ],
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <AiConsole />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = ['ai.read', 'ai.config.write', 'users.read'];
  http.get.mockImplementation((path: string) => {
    if (path === '/admin/ai/config') return Promise.resolve(config);
    if (path === '/admin/ai/usage') return Promise.resolve(usage);
    if (path === '/admin/ai/prompts') return Promise.resolve({ items: [prompt] });
    return Promise.resolve({ userId: 'x', days: 30, totals: counts(2) });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AI settings form rules', () => {
  it('empty means the environment value; only whole numbers in range are accepted', () => {
    expect(overrideOf('dailyRequests', '')).toBeNull();
    expect(overrideOf('dailyRequests', ' 20 ')).toBe(20);
    expect(overrideOf('dailyRequests', '100001')).toBeUndefined();
    expect(overrideOf('ratePerMinute', '0')).toBeUndefined();
    expect(overrideOf('monthlyTokens', '1.5')).toBeUndefined();
    expect(overrideOf('budgetMonthlyMicros', '0')).toBe(0);
  });

  it('builds the whole override body, or names the first invalid field', () => {
    const draft = draftOf(config);
    expect(configBody(draft, 'ok reason', 'k')).toEqual({
      body: {
        providerEnabled: true,
        model: null,
        limits: {
          dailyRequests: null,
          dailyTokens: null,
          monthlyRequests: null,
          monthlyTokens: null,
        },
        ratePerMinute: null,
        budgetMonthlyMicros: null,
        reason: 'ok reason',
        requestKey: 'k',
      },
    });
    expect(
      configBody({ ...draft, values: { ...draft.values, dailyTokens: 'x' } }, 'ok reason', 'k'),
    ).toEqual({ invalid: 'dailyTokens' });
    expect(configBody(draft, 'no', 'k')).toEqual({ invalid: 'reason' });
  });
});

describe('AiConsole', () => {
  it('shows provider, key configured yes/no, aggregates and a privacy note — never a key', async () => {
    renderPage();
    expect(await screen.findByText('Configured provider')).toBeTruthy();
    expect(screen.getByText(/Nobody's conversations or messages are ever shown here/)).toBeTruthy();
    expect(screen.getByText('API key configured')).toBeTruthy();
    expect(await screen.findByText('AI_TIMEOUT')).toBeTruthy();
    expect(screen.getByText('free v1')).toBeTruthy();
    expect(screen.getByText('Change on the System page').getAttribute('href')).toBe('/system');
    expect(document.body.textContent).not.toMatch(/sk-/);
  });

  it('saves overrides with a reason, a request key and step-up', async () => {
    const user = userEvent.setup();
    http.put.mockResolvedValue({
      changed: true,
      config: { ...config, limits: { ...config.limits, dailyRequests: value(20, 20) } },
    });
    renderPage();
    const daily = await screen.findByLabelText('Requests per user per day');
    await user.type(daily, '20');
    await user.selectOptions(screen.getByLabelText('Model'), 'fake-2');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Give a reason of 3 to 200 characters.')).toBeTruthy();
    expect(http.put).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Reason for the change'), 'Launch week limits');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(http.put).toHaveBeenCalledTimes(1));
    const [path, body] = http.put.mock.calls[0]!;
    expect(path).toBe('/admin/ai/config');
    expect(body).toMatchObject({
      providerEnabled: true,
      model: 'fake-2',
      limits: { dailyRequests: 20, dailyTokens: null },
      reason: 'Launch week limits',
    });
    expect(body.requestKey).toMatch(UUID);
    expect(stepUp.calls).toBe(1);
    expect(await screen.findByText('Saved. The next AI call uses the new settings.')).toBeTruthy();
  });

  it('refuses an out-of-range number before calling the API', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Requests per user per minute'), '0');
    await user.type(screen.getByLabelText('Reason for the change'), 'Testing limits');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(
      await screen.findByText('Enter a whole number in the allowed range, or leave it empty.'),
    ).toBeTruthy();
    expect(http.put).not.toHaveBeenCalled();
  });

  it('activates an older prompt version through step-up', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValue({
      changed: true,
      prompt: {
        ...prompt,
        activeVersion: 1,
        versions: prompt.versions.map((v) => ({ ...v, active: v.version === 1 })),
      },
    });
    renderPage();
    await user.type(
      await screen.findByLabelText('Reason for activating a version'),
      'Roll back wording',
    );
    await user.click(await screen.findByRole('button', { name: 'Activate version 1' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, body] = http.post.mock.calls[0]!;
    expect(path).toBe('/admin/ai/prompts/coach.chat/activate');
    expect(body).toMatchObject({ version: 1, reason: 'Roll back wording' });
    expect(body.requestKey).toMatch(UUID);
    expect(await screen.findByRole('button', { name: 'Activate version 2' })).toBeTruthy();
  });

  it('read-only analyst: no save, no activation, no per-account lookup', async () => {
    session.permissions = ['ai.read', 'dashboard.read'];
    renderPage();
    expect(
      await screen.findByText(/changing them needs the AI configuration permission/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    expect((screen.getByLabelText('Requests per user per day') as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(await screen.findByText('coach.chat')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Activate version/ })).toBeNull();
    expect(screen.queryByText("One account's usage")).toBeNull();
  });

  it('looks up one account by full id only', async () => {
    const user = userEvent.setup();
    renderPage();
    const input = await screen.findByLabelText('Account id');
    await user.type(input, 'someone@example.com');
    await user.click(screen.getByRole('button', { name: 'Show usage' }));
    expect(await screen.findByText('Enter a full account id.')).toBeTruthy();
    await user.clear(input);
    await user.type(input, '0190F0E8-0000-7000-8000-0000000000AA');
    await user.click(screen.getByRole('button', { name: 'Show usage' }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith(
        '/admin/ai/users/0190f0e8-0000-7000-8000-0000000000aa/usage',
        { days: '30' },
      ),
    );
  });

  it('renders in Persian with Persian digits', async () => {
    renderPage('fa');
    expect(await screen.findByText('ارائه‌دهندهٔ پیکربندی‌شده')).toBeTruthy();
    expect((await screen.findAllByText('۷')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/روز گذشته/).length).toBeGreaterThanOrEqual(3);
  });
});
