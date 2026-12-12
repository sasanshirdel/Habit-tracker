// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { MaintenanceSetting, SystemModuleSetting } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { retryAfterSecondsOf, SystemSettings } from './system-settings';

// P10-12 part 1 (ADR-0091): the System page lists every module (core locked on), switches optional
// ones through step-up, and turns maintenance on only after a confirmation, with fa/en notices.

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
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

const modules: SystemModuleSetting[] = [
  { key: 'habits', core: true, enabled: true, defaultEnabled: true, updatedAt: null },
  { key: 'journal', core: false, enabled: true, defaultEnabled: true, updatedAt: null },
  {
    key: 'payments',
    core: false,
    enabled: false,
    defaultEnabled: true,
    updatedAt: '2026-12-12T10:00:00.000Z',
  },
];

const maintenanceOff: MaintenanceSetting = {
  enabled: false,
  message: { en: null, fa: null },
  retryAfterSeconds: null,
  startedAt: null,
  updatedAt: '2026-12-12T10:00:00.000Z',
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <SystemSettings />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = ['system.read', 'system.flags.write', 'system.maintenance.write'];
  http.get.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/modules') ? { items: modules } : maintenanceOff),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SystemSettings', () => {
  it('lists every module; core modules are locked on, optional ones switchable', async () => {
    renderPage();
    const habits = await screen.findByRole('switch', { name: 'Habits' });
    expect((habits as HTMLButtonElement).disabled).toBe(true);
    expect(habits.getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('switch', { name: 'Journal' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(screen.getByRole('switch', { name: /Payments/ }).getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(screen.getByText('Maintenance is off.')).toBeTruthy();
  });

  it('switches an optional module through step-up and shows the new state', async () => {
    http.put.mockResolvedValue({ ...modules[1], enabled: false, updatedAt: '2026-12-12T11:00Z' });
    renderPage();
    await userEvent.click(await screen.findByRole('switch', { name: 'Journal' }));
    expect(http.put).toHaveBeenCalledWith('/admin/system/modules/journal', { enabled: false });
    expect(stepUp.calls).toBe(1);
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Journal' }).getAttribute('aria-checked')).toBe(
        'false',
      ),
    );
  });

  it('shows the localized error when the API refuses a switch', async () => {
    http.put.mockRejectedValue(new ApiError('SYSTEM_MODULE_LOCKED', 'locked', 409));
    renderPage();
    await userEvent.click(await screen.findByRole('switch', { name: 'Journal' }));
    expect(await screen.findByText(/Core modules are always on/)).toBeTruthy();
  });

  it('asks for confirmation before turning maintenance on, then sends the notices', async () => {
    http.put.mockResolvedValue({
      ...maintenanceOff,
      enabled: true,
      message: { en: 'Back soon', fa: 'به‌زودی' },
      retryAfterSeconds: 600,
      startedAt: '2026-12-12T11:00:00.000Z',
    });
    renderPage();
    await userEvent.type(await screen.findByLabelText('Notice (English)'), 'Back soon');
    await userEvent.type(screen.getByLabelText('Notice (Persian)'), 'به‌زودی');
    await userEvent.type(screen.getByLabelText('Suggested wait (minutes)'), '10');
    await userEvent.click(screen.getByRole('button', { name: 'Turn maintenance on' }));
    expect(http.put).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect(http.put).toHaveBeenCalledWith('/admin/system/maintenance', {
      enabled: true,
      message: { en: 'Back soon', fa: 'به‌زودی' },
      retryAfterSeconds: 600,
    });
    expect(await screen.findByText(/Maintenance is ON since/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn maintenance off' })).toBeTruthy();
  });

  it('refuses an invalid wait without calling the API', async () => {
    renderPage();
    await userEvent.type(await screen.findByLabelText('Suggested wait (minutes)'), '0');
    await userEvent.click(screen.getByRole('button', { name: 'Save notice' }));
    expect(http.put).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter whole minutes/)).toBeTruthy();
  });

  it('is read-only without the write permissions', async () => {
    session.permissions = ['system.read'];
    renderPage();
    expect(
      ((await screen.findByRole('switch', { name: 'Journal' })) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByRole('button', { name: 'Turn maintenance on' })).toBeNull();
    expect((screen.getByLabelText('Notice (English)') as HTMLInputElement).disabled).toBe(true);
  });

  it('renders in Persian', async () => {
    renderPage('fa');
    expect(await screen.findByRole('heading', { name: 'تنظیمات سیستم' })).toBeTruthy();
    expect((screen.getByRole('switch', { name: 'دفترچه' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe('retryAfterSecondsOf', () => {
  it('maps minutes to seconds, empty to null and anything else to undefined', () => {
    expect(retryAfterSecondsOf('')).toBeNull();
    expect(retryAfterSecondsOf(' 10 ')).toBe(600);
    expect(retryAfterSecondsOf('1440')).toBe(86_400);
    expect(retryAfterSecondsOf('0')).toBeUndefined();
    expect(retryAfterSecondsOf('1441')).toBeUndefined();
    expect(retryAfterSecondsOf('1.5')).toBeUndefined();
  });
});
