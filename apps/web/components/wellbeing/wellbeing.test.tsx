// @vitest-environment jsdom
import type {
  MoodRecord,
  MoodRecordList,
  WellbeingSettings,
  WellbeingSummary,
} from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { WellbeingPrompt } from './wellbeing-prompt';
import { WellbeingSettingsPanel } from './wellbeing-settings';
import { WellbeingView } from './wellbeing-view';

// Backlog P5-05 (ADR-0053): the explicit opt-in (consent dialog, opting out with or without
// deleting), the page while off (nothing read) and on (check-in with text-labelled scales, recent
// check-ins, confirmed delete), the journal prompt and the Persian (RTL) labels.

vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/overview',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
vi.mock('@/lib/auth/session', () => ({
  useSession: () => ({ data: { status: 'signed-in', user: { email: 'a@example.test' } } }),
}));

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const R1 = '00000000-0000-4000-8000-0000000000d1';

const record = (over: Partial<MoodRecord> = {}): MoodRecord => ({
  id: R1,
  recordedAt: '2026-12-01T08:00:00.000Z',
  localDate: '2026-12-01',
  mood: 4,
  energy: null,
  stress: 2,
  note: 'A calm morning',
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  ...over,
});

let settings: WellbeingSettings;
let records: MoodRecordList;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  settings = { enabled: false, consentedAt: null, recordCount: 0 };
  records = { from: '2026-11-02', to: '2026-12-01', data: [record()] };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/wellbeing/settings') return settings;
    if (path === '/account/preferences')
      return {
        locale: 'en',
        timezone: 'UTC',
        theme: 'dark',
        calendar: 'gregorian',
        weekStart: 'monday',
      };
    if (path === '/wellbeing/records') return records;
    if (path === '/wellbeing/summary') {
      const summary: WellbeingSummary = {
        from: '2026-11-25',
        to: '2026-12-01',
        days: [{ date: '2026-12-01', count: 1, mood: 4, energy: null, stress: 2 }],
      };
      return summary;
    }
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(() => cleanup());

function renderUi(ui: React.ReactNode, locale: Locale = 'en') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <main id="main" tabIndex={-1}>
            <input aria-label="Search" />
            {ui}
          </main>
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const en = messages.en;

describe('WellbeingSettingsPanel', () => {
  it('is off by default and turns on only after the consent box is ticked', async () => {
    const user = userEvent.setup();
    http.put.mockImplementation(async () => {
      settings = { enabled: true, consentedAt: '2026-12-01T08:00:00.000Z', recordCount: 0 };
      return settings;
    });
    renderUi(<WellbeingSettingsPanel />);
    expect(await screen.findByText(en.settings.wellbeing.statusOff)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: en.settings.wellbeing.turnOn }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(en.settings.wellbeing.consent.notMedical)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', {
      name: en.settings.wellbeing.consent.confirm,
    });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    await user.click(
      within(dialog).getByRole('checkbox', { name: en.settings.wellbeing.consent.agree }),
    );
    expect(confirm.hasAttribute('disabled')).toBe(false);
    await user.click(confirm);
    await waitFor(() =>
      expect(http.put).toHaveBeenCalledWith('/wellbeing/settings', {
        enabled: true,
        consent: true,
      }),
    );
    expect(await screen.findByText(en.settings.wellbeing.statusOn)).toBeTruthy();
  });

  it('turns off and can delete every check-in at the same time', async () => {
    const user = userEvent.setup();
    settings = { enabled: true, consentedAt: '2026-12-01T08:00:00.000Z', recordCount: 3 };
    http.put.mockResolvedValue({
      enabled: false,
      consentedAt: settings.consentedAt,
      recordCount: 0,
    });
    renderUi(<WellbeingSettingsPanel />);
    await user.click(await screen.findByRole('button', { name: en.settings.wellbeing.turnOff }));
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('checkbox', { name: en.settings.wellbeing.off.deleteData }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: en.settings.wellbeing.off.confirm }),
    );
    await waitFor(() =>
      expect(http.put).toHaveBeenCalledWith('/wellbeing/settings', {
        enabled: false,
        deleteData: true,
      }),
    );
  });
});

describe('WellbeingView', () => {
  it('while off explains how to turn it on and reads no check-ins', async () => {
    renderUi(<WellbeingView />);
    expect(await screen.findByText(en.wellbeing.off.title)).toBeTruthy();
    const link = screen.getByRole('link', { name: en.wellbeing.off.action });
    expect(link.getAttribute('href')).toBe('/en/settings/wellbeing');
    expect(http.get.mock.calls.map((c) => c[0])).not.toContain('/wellbeing/records');
  });

  it('checks in with text-labelled scales, lists check-ins and deletes one after confirming', async () => {
    const user = userEvent.setup();
    settings = { enabled: true, consentedAt: '2026-12-01T08:00:00.000Z', recordCount: 1 };
    http.post.mockResolvedValue(record({ id: '00000000-0000-4000-8000-0000000000d2' }));
    http.delete.mockResolvedValue(undefined);
    renderUi(<WellbeingView />);
    const form = await screen.findByRole('form', { name: en.wellbeing.checkIn.title });
    await user.click(within(form).getByRole('button', { name: en.wellbeing.checkIn.save }));
    expect(await within(form).findByText(en.wellbeing.checkIn.needOne)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    const mood = within(form).getByRole('group', { name: en.wellbeing.metrics.mood });
    const good = within(mood).getByRole('button', { name: `4 ${en.wellbeing.levels.mood['4']}` });
    await user.click(good);
    expect(good.getAttribute('aria-pressed')).toBe('true');
    const stress = within(form).getByRole('group', {
      name: new RegExp(en.wellbeing.metrics.stress),
    });
    await user.click(
      within(stress).getByRole('button', { name: `2 ${en.wellbeing.levels.stress['2']}` }),
    );
    await user.type(within(form).getByLabelText(en.wellbeing.checkIn.note), 'Slept well');
    await user.click(within(form).getByRole('button', { name: en.wellbeing.checkIn.save }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/wellbeing/records', {
        mood: 4,
        energy: null,
        stress: 2,
        note: 'Slept well',
      }),
    );

    const item = document.querySelector(`[data-wellbeing-record="${R1}"]`) as HTMLElement;
    expect(item.textContent).toContain('Mood: 4 of 5 (Good)');
    expect(item.textContent).toContain('Stress: 2 of 5 (Low)');
    expect(item.textContent).toContain('A calm morning');
    await user.click(within(item).getByRole('button', { name: /Delete the check-in of/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('button', { name: en.wellbeing.confirmDelete.confirm }),
    );
    await waitFor(() => expect(http.delete).toHaveBeenCalledWith(`/wellbeing/records/${R1}`));
    expect(document.querySelector('[data-wellbeing-summary-days="1"]')).toBeTruthy();
  });

  it('labels the scales in Persian', async () => {
    settings = { enabled: true, consentedAt: '2026-12-01T08:00:00.000Z', recordCount: 1 };
    renderUi(<WellbeingView />, 'fa');
    const group = await screen.findByRole('group', { name: messages.fa.wellbeing.metrics.energy });
    expect(
      within(group).getByRole('button', { name: `۵ ${messages.fa.wellbeing.levels.energy['5']}` }),
    ).toBeTruthy();
  });
});

describe('WellbeingPrompt', () => {
  it('renders nothing while off and a check-in link while on', async () => {
    renderUi(<WellbeingPrompt />);
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith('/wellbeing/settings', expect.anything()),
    );
    expect(document.querySelector('[data-wellbeing-prompt]')).toBeNull();
    cleanup();
    settings = { enabled: true, consentedAt: '2026-12-01T08:00:00.000Z', recordCount: 0 };
    renderUi(<WellbeingPrompt />);
    const link = await screen.findByRole('link', { name: en.wellbeing.prompt.action });
    expect(link.getAttribute('href')).toBe('/en/wellbeing');
  });
});
