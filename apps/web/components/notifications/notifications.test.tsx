// @vitest-environment jsdom
import type {
  AppNotification,
  NotificationList,
  NotificationPreferences,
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
import { NotificationBell } from './notification-bell';
import { NotificationPreferencesPanel } from './notification-preferences';
import { NotificationsView } from './notifications-view';

// Backlog P8-04 (ADR-0070): the bell (badge in the locale's digits, capped at 99+), the centre
// (text from message keys with a generic fallback, mark read / all read, dismiss, empty state) and
// the preferences matrix (push and email disabled, "Coming soon"; a toggle saves at once).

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

const N1 = '00000000-0000-4000-8000-0000000000a1';
const N2 = '00000000-0000-4000-8000-0000000000a2';

const note = (over: Partial<AppNotification> = {}): AppNotification => ({
  id: N1,
  category: 'reports',
  type: 'review.weekly_ready',
  titleKey: 'reviewWeeklyReady.title',
  bodyKey: 'reviewWeeklyReady.body',
  params: {},
  link: '/reviews',
  createdAt: '2026-12-04T08:00:00.000Z',
  readAt: null,
  ...over,
});

const PREFS: NotificationPreferences = {
  channels: [
    { channel: 'in_app', available: true },
    { channel: 'push', available: false },
    { channel: 'email', available: false },
  ],
  categories: {
    habits: { in_app: true, push: false, email: false },
    tasks: { in_app: true, push: false, email: false },
    goals: { in_app: true, push: false, email: false },
    focus: { in_app: true, push: false, email: false },
    milestones: { in_app: true, push: false, email: false },
    inactivity: { in_app: true, push: false, email: false },
    reports: { in_app: true, push: false, email: false },
  },
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
  reminders: { time: '09:00', inactivity: false, inactivityDays: 3 },
  timeZone: 'Asia/Tehran',
  emailVerified: false,
};

let unread = 0;
let list: NotificationList;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  unread = 3;
  list = {
    data: [
      note(),
      note({
        id: N2,
        titleKey: 'someFuture.title',
        bodyKey: null,
        readAt: '2026-12-04T09:00:00.000Z',
      }),
    ],
    page: { nextCursor: null, hasMore: false, limit: 20 },
    unreadCount: 1,
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/notifications/unread-count') return { count: unread };
    if (path === '/notifications') return list;
    if (path === '/notification-preferences') return PREFS;
    if (path === '/push/public-key') return { available: false, publicKey: null };
    if (path === '/account/preferences')
      return {
        locale: 'en',
        timezone: 'UTC',
        theme: 'dark',
        calendar: 'gregorian',
        weekStart: 'monday',
      };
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
          {ui}
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const en = messages.en;

describe('NotificationBell', () => {
  it('links to the centre with the unread count in the badge and the label', async () => {
    renderUi(<NotificationBell />);
    const bell = await screen.findByRole('link', { name: /3 unread/ });
    expect(bell.getAttribute('href')).toBe('/en/notifications');
    await waitFor(() =>
      expect(bell.querySelector('[data-notification-badge]')?.textContent).toBe('3'),
    );
  });

  it('uses Persian digits and caps the badge at 99+', async () => {
    unread = 120;
    renderUi(<NotificationBell />, 'fa');
    await waitFor(() =>
      expect(document.querySelector('[data-notification-badge]')?.textContent).toBe('۹۹+'),
    );
  });

  it('shows no badge with nothing unread', async () => {
    unread = 0;
    renderUi(<NotificationBell />);
    const bell = await screen.findByRole('link', { name: /none unread/ });
    expect(bell.querySelector('[data-notification-badge]')).toBeNull();
  });
});

describe('NotificationsView', () => {
  it('renders text from message keys, with a generic title for an unknown key', async () => {
    renderUi(<NotificationsView />);
    expect(
      await screen.findByText(en.notifications.templates.reviewWeeklyReady.title),
    ).toBeTruthy();
    expect(screen.getByText(en.notifications.templates.reviewWeeklyReady.body)).toBeTruthy();
    expect(screen.getByText(en.notifications.fallbackTitle)).toBeTruthy();
    expect(screen.queryByText('someFuture.title')).toBeNull();
    const items = document.querySelectorAll('[data-notification-item]');
    expect([...items].map((i) => i.getAttribute('data-read'))).toEqual(['false', 'true']);
  });

  it('marks one read, all read, and dismisses', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValue({});
    http.delete.mockResolvedValue(undefined);
    renderUi(<NotificationsView />);
    const first = (
      await screen.findByText(en.notifications.templates.reviewWeeklyReady.title)
    ).closest('li')!;
    await user.click(within(first).getByRole('button', { name: en.notifications.markRead }));
    expect(http.post).toHaveBeenCalledWith(`/notifications/${N1}/read`);
    await user.click(screen.getByRole('button', { name: en.notifications.markAllRead }));
    expect(http.post).toHaveBeenCalledWith('/notifications/read-all');
    await user.click(
      within(first).getByRole('button', {
        name: `Dismiss: ${en.notifications.templates.reviewWeeklyReady.title}`,
      }),
    );
    expect(http.delete).toHaveBeenCalledWith(`/notifications/${N1}`);
  });

  it('shows the empty state', async () => {
    list = { data: [], page: { nextCursor: null, hasMore: false, limit: 20 }, unreadCount: 0 };
    renderUi(<NotificationsView />);
    expect(await screen.findByText(en.notifications.empty)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: en.notifications.markAllRead }).hasAttribute('disabled'),
    ).toBe(true);
  });
});

describe('NotificationPreferencesPanel', () => {
  it('shows push and email as not available, and saves an in-app toggle at once', async () => {
    const user = userEvent.setup();
    http.put.mockImplementation(async () => ({
      ...PREFS,
      categories: { ...PREFS.categories, reports: { in_app: false, push: false, email: false } },
    }));
    renderUi(<NotificationPreferencesPanel />);
    const reportsInApp = await screen.findByRole('checkbox', {
      name: 'In-app notifications for Weekly and monthly reviews',
    });
    const reportsPush = screen.getByRole('checkbox', {
      name: 'Push notifications for Weekly and monthly reviews',
    });
    expect(reportsPush.hasAttribute('disabled')).toBe(true);
    expect(screen.getAllByText(en.settings.notifications.notAvailable)).toHaveLength(2);
    expect(screen.queryByText(en.settings.notifications.emailUnverified)).toBeNull();
    // P8-05: without VAPID keys on the server the push section says so and offers no button.
    expect(await screen.findByText(en.settings.notifications.push.unavailable)).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: en.settings.notifications.push.enable }),
    ).toBeNull();
    await user.click(reportsInApp);
    expect(http.put).toHaveBeenCalledWith('/notification-preferences', {
      categories: { reports: { in_app: false, push: false, email: false } },
    });
  });

  it('P8-06: email configured but the address unverified → disabled with a note; verified → enabled', async () => {
    const configured = {
      ...PREFS,
      channels: PREFS.channels.map((c) => (c.channel === 'email' ? { ...c, available: true } : c)),
    };
    http.get.mockImplementation(async (path: string) =>
      path === '/notification-preferences' ? configured : { available: false, publicKey: null },
    );
    renderUi(<NotificationPreferencesPanel />);
    const email = await screen.findByRole('checkbox', {
      name: 'Email notifications for Weekly and monthly reviews',
    });
    expect(email.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(en.settings.notifications.emailUnverified)).toBeTruthy();
    expect(screen.getAllByText(en.settings.notifications.verifyFirst)).toHaveLength(1);
    cleanup();
    http.get.mockImplementation(async (path: string) =>
      path === '/notification-preferences'
        ? { ...configured, emailVerified: true }
        : { available: false, publicKey: null },
    );
    renderUi(<NotificationPreferencesPanel />);
    const verified = await screen.findByRole('checkbox', {
      name: 'Email notifications for Weekly and monthly reviews',
    });
    expect(verified.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(en.settings.notifications.emailUnverified)).toBeNull();
  });

  it('refuses quiet hours that start and end at the same time', async () => {
    const user = userEvent.setup();
    http.put.mockResolvedValue(PREFS);
    renderUi(<NotificationPreferencesPanel />);
    await user.click(
      await screen.findByRole('checkbox', { name: en.settings.notifications.quietEnabled }),
    );
    const end = screen.getByLabelText(en.settings.notifications.quietEnd);
    await user.clear(end);
    await user.type(end, '22:00');
    expect(await screen.findByText(en.settings.notifications.sameTime)).toBeTruthy();
    expect(
      screen
        .getByRole('button', { name: en.settings.notifications.saveQuiet })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('P8-07: saves the reminder time and the opt-in inactivity nudge', async () => {
    const user = userEvent.setup();
    http.put.mockResolvedValue({
      ...PREFS,
      reminders: { time: '09:00', inactivity: true, inactivityDays: 5 },
    });
    renderUi(<NotificationPreferencesPanel />);
    const r = en.settings.notifications.reminders;
    const days = await screen.findByLabelText(r.inactivityDays);
    expect(days.hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: r.inactivity }));
    await user.selectOptions(days, '5');
    await user.click(screen.getByRole('button', { name: r.save }));
    expect(http.put).toHaveBeenCalledWith('/notification-preferences', {
      reminders: { time: '09:00', inactivity: true, inactivityDays: 5 },
    });
  });
});
