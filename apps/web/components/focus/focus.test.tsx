// @vitest-environment jsdom
import type { FocusSession, FocusState, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { FocusView } from './focus-view';
import { formatClock, viewAt } from './use-focus-clock';

// Backlog P5-01 (ADR-0049): the focus timer — drawn from server timestamps (never a counter),
// start / pause / resume / finish, the phase announcements, the tab title, the distraction-free
// view and Escape, the refetch when a segment runs out, and Persian digits in fa.

const nav = vi.hoisted(() => ({ query: '' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/focus',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.query) }));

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

const S1 = '00000000-0000-4000-8000-0000000000f1';
const TASK = '00000000-0000-4000-8000-0000000000a1';
const MIN = 60_000;

const session = (over: Partial<FocusSession> = {}): FocusSession => ({
  id: S1,
  kind: 'focus',
  status: 'active',
  task: null,
  goal: null,
  startedAt: new Date(Date.now() - 10 * MIN).toISOString(),
  endedAt: null,
  plannedMinutes: 25,
  actualSeconds: null,
  pausedMs: 0,
  pausedAt: null,
  interruptions: 0,
  note: null,
  version: 1,
  ...over,
});

const focusState = (over: Partial<FocusState> = {}): FocusState => ({
  serverNow: new Date().toISOString(),
  timeZone: 'UTC',
  active: null,
  lastEnded: null,
  settings: {
    focusMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    longBreakEvery: 4,
    dailyTargetMinutes: 120,
    autoStartBreaks: true,
    soundEnabled: false,
    version: 0,
    updatedAt: null,
  },
  today: {
    date: '2030-01-08',
    focusSeconds: 1800,
    completedSessions: 1,
    abandonedSessions: 0,
    targetMinutes: 120,
    targetPercent: 25,
  },
  cycle: { completedInCycle: 1, nextBreakKind: 'short_break' },
  ...over,
});

let current: FocusState;
let prefs: UserPreferences;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.query = '';
  current = focusState();
  prefs = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/focus/state') return { ...current, serverNow: new Date().toISOString() };
    if (path === '/focus/sessions') {
      return {
        items: [],
        nextCursor: null,
        totals: { focusSeconds: 0, completedSessions: 0, abandonedSessions: 0 },
        from: '2029-12-10',
        to: '2030-01-08',
      };
    }
    if (path === '/tasks') {
      return { data: [{ id: TASK, title: 'Write essay', status: 'todo' }], truncated: false };
    }
    if (path === '/goals') return { data: [], truncated: false };
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(() => {
  cleanup();
  document.title = '';
});

function renderView(locale: Locale = 'en') {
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
          <FocusView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const remaining = () => document.querySelector('[data-focus-remaining]')!.textContent ?? '';

describe('focus clock helpers', () => {
  it('formats durations in the locale digits', () => {
    expect(formatClock(25 * MIN, 'en')).toBe('25:00');
    expect(formatClock(61_001, 'en')).toBe('1:02');
    expect(formatClock(2 * 60 * MIN + 5_000, 'en')).toBe('2:00:05');
    expect(formatClock(-5, 'en')).toBe('0:00');
    expect(formatClock(25 * MIN, 'fa')).toBe('۲۵:۰۰');
  });

  it('computes the view from timestamps and the clock offset, not a counter', () => {
    const now = Date.parse('2030-01-08T10:00:00Z');
    const s = session({ startedAt: '2030-01-08T09:50:00Z' });
    expect(viewAt(s, 0, now).remainingMs).toBe(15 * MIN);
    // The server clock is 2 minutes ahead of the browser's.
    expect(viewAt(s, 2 * MIN, now).remainingMs).toBe(13 * MIN);
    const paused = session({ startedAt: '2030-01-08T09:50:00Z', pausedAt: '2030-01-08T09:55:00Z' });
    expect(viewAt(paused, 0, now + 60 * MIN).remainingMs).toBe(20 * MIN);
  });
});

describe('focus screen (P5-01)', () => {
  it('shows the ready timer and today against the target, then starts with the chosen task', async () => {
    nav.query = `taskId=${TASK}`;
    renderView();
    expect(await screen.findByText('Ready to focus')).toBeTruthy();
    expect(remaining()).toBe('25:00');
    expect(screen.getByText('Today: 30 of 120 min focused')).toBeTruthy();
    expect(screen.getByText('1 focus block')).toBeTruthy();
    await waitFor(() =>
      expect((document.querySelector('[data-focus-task-select]') as HTMLSelectElement).value).toBe(
        TASK,
      ),
    );
    http.post.mockResolvedValueOnce(
      focusState({ active: session({ startedAt: new Date().toISOString() }) }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start focus' }));
    expect(http.post).toHaveBeenCalledWith('/focus/sessions', {
      kind: 'focus',
      taskId: TASK,
      goalId: null,
    });
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeTruthy();
    expect(document.querySelector('[data-focus-phase]')!.getAttribute('data-focus-phase')).toBe(
      'focus',
    );
    await waitFor(() =>
      expect(document.querySelector('[data-focus-announcer]')!.textContent).toBe(
        'Focus block started.',
      ),
    );
    expect(document.title).toMatch(/^(25:00|24:5\d) · Focus$/);
  });

  it('draws the remaining time of a running block from its start, and pauses it', async () => {
    current = focusState({ active: session() });
    renderView();
    await screen.findByRole('button', { name: 'Pause' });
    expect(remaining()).toMatch(/^1[45]:\d\d$/);
    http.post.mockResolvedValueOnce(
      focusState({ active: session({ pausedAt: new Date().toISOString(), interruptions: 1 }) }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(http.post).toHaveBeenCalledWith(`/focus/sessions/${S1}/pause`, {});
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeTruthy();
    expect(screen.getByText('Paused')).toBeTruthy();
  });

  it('offers the break after a completed block when breaks are manual', async () => {
    current = focusState({
      lastEnded: session({
        status: 'completed',
        endedAt: new Date().toISOString(),
        actualSeconds: 1500,
      }),
      settings: { ...focusState().settings, autoStartBreaks: false },
    });
    renderView();
    const start = await screen.findByRole('button', { name: 'Start short break' });
    http.post.mockResolvedValueOnce(
      focusState({
        active: session({
          kind: 'short_break',
          plannedMinutes: 5,
          startedAt: new Date().toISOString(),
        }),
      }),
    );
    await userEvent.click(start);
    expect(http.post).toHaveBeenCalledWith('/focus/sessions', { kind: 'short_break' });
    expect(await screen.findByRole('button', { name: 'Skip break' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Abandon' })).toBeNull();
  });

  it('asks the server again when a block runs out (it settles it)', async () => {
    current = focusState({
      active: session({ startedAt: new Date(Date.now() - 30 * MIN).toISOString() }),
    });
    renderView();
    await screen.findByRole('button', { name: 'Finish' });
    current = focusState({ lastEnded: session({ status: 'completed', actualSeconds: 1500 }) });
    await waitFor(
      () => expect(http.get.mock.calls.filter(([p]) => p === '/focus/state').length).toBe(2),
      { timeout: 3000 },
    );
    expect(await screen.findByText('Ready to focus')).toBeTruthy();
  });

  it('enters the distraction-free view and leaves it with Escape', async () => {
    current = focusState({ active: session() });
    renderView();
    await userEvent.click(await screen.findByRole('button', { name: 'Distraction-free' }));
    const dialog = screen.getByRole('dialog', { name: 'Distraction-free focus' });
    expect(dialog.querySelector('[data-focus-remaining]')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement?.hasAttribute('data-focus-exit-distraction-free')).toBe(true),
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('saves the settings with the version it read', async () => {
    renderView();
    await userEvent.click(await screen.findByRole('button', { name: 'Timer settings' }));
    const focus = document.querySelector('[data-focus-setting="focusMinutes"]') as HTMLInputElement;
    await userEvent.clear(focus);
    await userEvent.type(focus, '3');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Focus (minutes) must be a whole number from 5 to 120.'),
    ).toBeTruthy();
    await userEvent.clear(focus);
    await userEvent.type(focus, '50');
    http.put.mockResolvedValueOnce({ ...focusState().settings, focusMinutes: 50, version: 1 });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(http.put).toHaveBeenCalledWith('/focus/settings', {
        focusMinutes: 50,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        longBreakEvery: 4,
        dailyTargetMinutes: 120,
        autoStartBreaks: true,
        soundEnabled: false,
        expectedVersion: 0,
      }),
    );
  });

  it('uses Persian digits and words in fa', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri' };
    renderView('fa');
    expect(await screen.findByText('آمادهٔ تمرکز')).toBeTruthy();
    expect(remaining()).toBe('۲۵:۰۰');
    expect(screen.getByText('امروز: ۳۰ از ۱۲۰ دقیقه تمرکز')).toBeTruthy();
  });
});
