// @vitest-environment jsdom
import { SYSTEM_MODULE_KEYS, type SystemStatusResponse } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NavItem } from '@/components/shell/nav-link';
import type { ApiClient } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { makeQueryClient } from '@/lib/api/query-client';
import type { Locale } from '@/lib/i18n/config';
import { messages } from '@/lib/i18n/messages';
import { sections } from '@/lib/navigation/sections';
import { SYSTEM_STATUS_KEY } from '@/lib/system/status';
import { ModuleVisible } from './module-visible';
import { AuthMaintenanceNotice, SystemGate } from './system-gate';
import { SystemStatusProvider } from './system-status-provider';

const nav = vi.hoisted(() => ({ pathname: '/overview', locale: 'en' }));
vi.mock('@/lib/i18n/navigation', () => ({
  usePathname: () => nav.pathname,
  Link: ({
    href,
    locale,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; locale?: string }) => (
    <a href={`/${locale ?? nav.locale}${href}`} {...props} />
  ),
}));

afterEach(() => {
  cleanup();
  nav.pathname = '/overview';
});

const allOn = Object.fromEntries(
  SYSTEM_MODULE_KEYS.map((k) => [k, true]),
) as SystemStatusResponse['modules'];
const OFF: SystemStatusResponse['maintenance'] = {
  active: false,
  message: null,
  retryAfterSeconds: null,
  since: null,
};

function clientAnswering(...answers: SystemStatusResponse[]) {
  let i = 0;
  const get = vi.fn(() => Promise.resolve(answers[Math.min(i++, answers.length - 1)]));
  return { client: { get } as unknown as ApiClient, get };
}

function renderWith(locale: Locale, client: ApiClient, children: ReactNode) {
  nav.locale = locale;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <SystemStatusProvider client={client}>{children}</SystemStatusProvider>
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const section = (key: string) => sections.find((s) => s.key === key)!;

describe('module switches in the web app (P10-12)', () => {
  it('hides a switched-off module’s navigation item; core items always show', async () => {
    const { client } = clientAnswering({ modules: { ...allOn, goals: false }, maintenance: OFF });
    renderWith(
      'en',
      client,
      <ul>
        <NavItem section={section('habits')} variant="sidebar" />
        <NavItem section={section('goals')} variant="sidebar" />
        <NavItem section={section('tasks')} variant="sidebar" />
      </ul>,
    );
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Goals' })).toBeNull());
    expect(screen.getByRole('link', { name: 'Habits' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tasks' })).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('shows everything without a provider or before the status loads', () => {
    nav.locale = 'en';
    render(
      <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
        <ul>
          <NavItem section={section('goals')} variant="sidebar" />
        </ul>
        <ModuleVisible module="journal">
          <p>journal entry point</p>
        </ModuleVisible>
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole('link', { name: 'Goals' })).toBeTruthy();
    expect(screen.getByText('journal entry point')).toBeTruthy();
  });

  it('replaces a switched-off module’s page with a notice and a way home (fa)', async () => {
    nav.pathname = '/journal';
    const { client } = clientAnswering({ modules: { ...allOn, journal: false }, maintenance: OFF });
    renderWith(
      'fa',
      client,
      <SystemGate>
        <p>journal page</p>
      </SystemGate>,
    );
    expect(await screen.findByRole('heading', { name: 'فعلاً در دسترس نیست' })).toBeTruthy();
    expect(screen.queryByText('journal page')).toBeNull();
    expect(screen.getByRole('link', { name: 'رفتن به نمای کلی' }).getAttribute('href')).toBe(
      '/fa/overview',
    );
  });

  it('keeps core pages and enabled modules', async () => {
    nav.pathname = '/habits';
    const { client, get } = clientAnswering({
      modules: { ...allOn, journal: false },
      maintenance: OFF,
    });
    renderWith('en', client, <SystemGate>habits page</SystemGate>);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByText('habits page')).toBeTruthy();
  });
});

describe('maintenance in the web app (P10-12)', () => {
  const ON: SystemStatusResponse = {
    modules: allOn,
    maintenance: {
      active: true,
      message: { en: 'Upgrading the database.', fa: 'در حال به‌روزرسانی.' },
      retryAfterSeconds: 900,
      since: '2027-01-14T09:00:00.000Z',
    },
  };

  it('shows the maintenance screen with the notice in the reader’s language; retry re-reads', async () => {
    const { client, get } = clientAnswering(ON, { modules: allOn, maintenance: OFF });
    renderWith('en', client, <SystemGate>app page</SystemGate>);
    expect(await screen.findByRole('heading', { name: 'We’ll be right back' })).toBeTruthy();
    expect(screen.getByText('Upgrading the database.').getAttribute('lang')).toBe('en');
    expect(screen.getByText('Try again in about 15 minutes.')).toBeTruthy();
    expect(screen.queryByText('app page')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('app page')).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('Persian: the Persian notice, marked rtl', async () => {
    const { client } = clientAnswering(ON);
    renderWith('fa', client, <SystemGate>app page</SystemGate>);
    expect(await screen.findByRole('heading', { name: 'به‌زودی برمی‌گردیم' })).toBeTruthy();
    const notice = screen.getByText('در حال به‌روزرسانی.');
    expect(notice.getAttribute('lang')).toBe('fa');
    expect(notice.getAttribute('dir')).toBe('rtl');
  });

  it('the auth pages get a non-blocking banner', async () => {
    const { client } = clientAnswering(ON);
    renderWith('en', client, <AuthMaintenanceNotice />);
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.getByText('Signing in is paused during maintenance.')).toBeTruthy();
  });

  it('a 503 MAINTENANCE from any request refreshes the status at once', async () => {
    const queryClient = makeQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await queryClient
      .fetchQuery({
        queryKey: ['habits'],
        queryFn: () => Promise.reject(new ApiError('MAINTENANCE', 'maintenance', { status: 503 })),
        retry: false,
      })
      .catch(() => undefined);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [...SYSTEM_STATUS_KEY] });
    invalidate.mockClear();
    await queryClient
      .fetchQuery({
        queryKey: ['tasks'],
        queryFn: () => Promise.reject(new ApiError('NOT_FOUND', 'nope', { status: 404 })),
        retry: false,
      })
      .catch(() => undefined);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
