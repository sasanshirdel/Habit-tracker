// @vitest-environment jsdom
import { addDays } from '@habit/habit-engine';
import type {
  HabitActivityItem,
  HabitConsistencyBucket,
  HabitDetail,
  HabitMetrics,
  HabitNote,
  HabitStatusRange,
  UserPreferences,
} from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  heatLevelOf,
  heatmapColumns,
  monthGrid,
  shiftMonth,
  windowRange,
} from '@/lib/habits/detail';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { day } from '../test-fixtures';
import { HabitDetailView } from './habit-detail-view';

// Backlog P3-09 (ADR-0037): the habit detail page — header, stat tiles and their window, the
// history calendar in both calendars (month navigation, editing a past day), the accessible
// heatmap, trends, private notes, activity and the not-found state.

const push = vi.hoisted(() => vi.fn());
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push, replace: push }),
  Link: ({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={`/en${href}`} {...props} />
  ),
}));

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: { get: http.get, post: http.post, patch: http.patch, delete: http.delete },
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const TODAY = '2026-11-28'; // a Saturday; 7 Azar 1405
const HABIT_ID = '00000000-0000-4000-8000-000000000901';
const t = messages.en.habits.detail;

const detail: HabitDetail = {
  habit: {
    id: HABIT_ID,
    categoryId: null,
    goalId: null,
    type: 'binary',
    name: 'Stretch',
    description: 'Ten minutes after waking up.',
    unit: null,
    icon: null,
    color: 'teal',
    startsOn: '2026-09-01',
    endsOn: null,
    preferredTime: null,
    reminderTimes: [],
    position: 0,
    version: 1,
    archivedAt: null,
    deletedAt: null,
    createdAt: '2026-09-01T06:00:00.000Z',
    updatedAt: '2026-09-01T06:00:00.000Z',
  },
  scheduleVersions: [
    {
      id: 'v-1',
      effectiveFrom: '2026-09-01',
      effectiveTo: null,
      schedule: { kind: 'weekdays', daysOfWeek: [1, 3, 5] },
      target: null,
      graceDays: 0,
      weekStart: 'monday',
      calendar: 'gregorian',
      createdAt: '2026-09-01T06:00:00.000Z',
    },
  ],
  currentVersionId: 'v-1',
  goal: null,
};

let prefs: UserPreferences;
let notes: HabitNote[];
let activity: HabitActivityItem[];

/** Statuses for any range: completed every third day, missed otherwise, nothing after today. */
function statuses(from: string, to: string): HabitStatusRange {
  const days = [];
  for (let d = from, i = 0; d <= to; d = addDays(d, 1), i++) {
    days.push(
      d > TODAY
        ? day(d, { timing: 'future' })
        : d < detail.habit.startsOn
          ? day(d, {
              scheduleState: 'inactive',
              status: 'not_scheduled',
              inactiveReason: 'before_start',
            })
          : i % 3 === 0
            ? day(d, { status: 'completed', record: { value: 1, skipped: false } })
            : d === TODAY
              ? day(d)
              : day(d, { status: 'missed' }),
    );
  }
  return { habitId: HABIT_ID, today: TODAY, from, to, days, periods: [] };
}

const bucket = (start: string, rate: number | null): HabitConsistencyBucket => ({
  start,
  end: addDays(start, 6),
  partial: false,
  completed: rate === null ? 0 : Math.round(rate * 10),
  missed: rate === null ? 0 : 10 - Math.round(rate * 10),
  skipped: 0,
  open: 0,
  rate,
});

function metrics(from: string, to: string): HabitMetrics {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  return {
    habitId: HABIT_ID,
    today: TODAY,
    unit: 'day',
    from,
    to,
    history: { from: '2026-09-01', to: TODAY, complete: true },
    currentStreak: { length: 4, start: '2026-11-20', end: TODAY, truncated: false },
    longestStreak: { length: 9, start: '2026-10-01', end: '2026-10-20', truncated: false },
    streaks: [],
    completion: {
      completed: days === 30 ? 6 : 20,
      missed: days === 30 ? 2 : 10,
      skipped: 0,
      open: 1,
      rate: days === 30 ? 0.75 : 2 / 3,
    },
    weekly: [bucket('2026-11-16', 0.5), bucket('2026-11-23', null)],
    monthly: [bucket('2026-10-01', 0.8), bucket('2026-11-01', 0.6)],
  };
}

const page = <T,>(data: T[]) => ({ data, page: { nextCursor: null, hasMore: false, limit: 20 } });

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-28T08:00:00Z'));
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  prefs = {
    locale: 'en',
    timezone: 'Asia/Tehran',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  notes = [];
  activity = [
    {
      kind: 'check_in',
      id: '00000000-0000-7000-8000-000000000003',
      at: '2026-11-27T10:00:00.000Z',
      localDate: '2026-11-27',
      action: 'set',
      value: 1,
    },
    {
      kind: 'created',
      id: HABIT_ID,
      at: '2026-09-01T06:00:00.000Z',
      startsOn: '2026-09-01',
    },
  ];
  http.get.mockImplementation(
    async (path: string, options?: { query?: Record<string, string> }) => {
      const q = options?.query ?? {};
      if (path === `/habits/${HABIT_ID}`) return detail;
      if (path === '/account/preferences') return prefs;
      if (path === '/habit-categories') return page([]);
      if (path === `/habits/${HABIT_ID}/statuses`) return statuses(q.from!, q.to!);
      if (path === `/habits/${HABIT_ID}/metrics`) return metrics(q.from!, q.to!);
      if (path === `/habits/${HABIT_ID}/notes`) return page(notes);
      if (path === `/habits/${HABIT_ID}/activity`) return page(activity);
      if (path === '/goals') return { data: [], truncated: false };
      throw new Error(`unexpected GET ${path}`);
    },
  );
});
afterEach(cleanup);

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
          <HabitDetailView habitId={HABIT_ID} />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
  return queryClient;
}

const user = () => userEvent.setup({ advanceTimers: () => undefined });
const stat = (key: string) => document.querySelector(`[data-stat="${key}"]`)!;

describe('pure helpers', () => {
  it('builds Gregorian and Solar Hijri month grids from the week start', () => {
    const g = monthGrid(TODAY, { calendar: 'gregorian', weekStart: 'monday' });
    expect(g[0]).toEqual([null, null, null, null, null, null, '2026-11-01']);
    expect(g.flat().filter(Boolean)).toHaveLength(30);
    expect(g[0]![6]).toBe('2026-11-01'); // Sunday, last column of a Monday week
    const h = monthGrid(TODAY, { calendar: 'solar_hijri', weekStart: 'saturday' });
    // Azar 1405 runs 2026-11-22 (a Sunday) … 2026-12-21: 30 days.
    expect(h.flat().filter(Boolean)).toHaveLength(30);
    expect(h[0]!.slice(0, 2)).toEqual([null, '2026-11-22']);
    expect(shiftMonth(TODAY, -1, { calendar: 'solar_hijri', weekStart: 'saturday' })).toBe(
      '2026-10-23',
    );
    expect(shiftMonth(TODAY, 1, { calendar: 'gregorian', weekStart: 'monday' })).toBe('2026-12-01');
  });

  it('lays the heatmap out in whole weeks and never draws by colour alone', () => {
    const { from, to } = windowRange(TODAY, 366);
    const columns = heatmapColumns(from, to, { calendar: 'gregorian', weekStart: 'monday' });
    expect(columns.every((c) => c.length === 7)).toBe(true);
    expect(columns.flat().filter(Boolean)).toHaveLength(366);
    expect(heatLevelOf(day('2026-11-20', { status: 'completed' }))).toBe(4);
    expect(heatLevelOf(day('2026-11-20', { status: 'missed' }))).toBe('missed');
    expect(heatLevelOf(day('2026-11-20', { status: 'skipped' }))).toBe('skipped');
    expect(
      heatLevelOf(
        day('2026-11-20', {
          progress: { value: 5, target: null, met: false, partial: true, percent: 50 },
        }),
      ),
    ).toBe(2);
  });
});

describe('habit detail page', () => {
  it('shows the header, schedule in words, description, goal placeholder and the stat tiles', async () => {
    renderView();
    expect(await screen.findByRole('heading', { level: 1, name: 'Stretch' })).toBeTruthy();
    expect(document.querySelector('[data-schedule-summary]')!.textContent).toContain(
      'Every Monday, Wednesday, and Friday',
    );
    expect(document.querySelector('[data-habit-description]')!.textContent).toBe(
      'Ten minutes after waking up.',
    );
    expect(document.querySelector('[data-related-goal]')!.textContent).toBe(t.goal.empty);
    await waitFor(() => expect(stat('current').textContent).toContain('4 days'));
    expect(stat('longest').textContent).toContain('9 days');
    expect(stat('rate').textContent).toContain('75%');
    expect(stat('total').textContent).toContain('6');
  });

  it('switches the stats window (30 / 90 / 365 days)', async () => {
    renderView();
    await waitFor(() => expect(stat('rate').textContent).toContain('75%'));
    await user().click(screen.getByRole('button', { name: t.stats.windows['90'] }));
    await waitFor(() => expect(stat('rate').textContent).toContain('67%'));
    expect(http.get).toHaveBeenCalledWith(
      `/habits/${HABIT_ID}/metrics`,
      expect.objectContaining({ query: { from: addDays(TODAY, -89), to: TODAY } }),
    );
    expect(
      screen.getByRole('button', { name: t.stats.windows['90'] }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('navigates months in the Gregorian calendar and stops at the current month', async () => {
    renderView();
    const calendar = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-history-calendar]');
      if (!el) throw new Error('no calendar');
      return el;
    });
    const scope = within(calendar);
    expect(scope.getByRole('heading', { level: 3 }).textContent).toBe('November 2026');
    expect(
      (scope.getByRole('button', { name: t.calendar.next }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user().click(scope.getByRole('button', { name: t.calendar.previous }));
    expect(scope.getByRole('heading', { level: 3 }).textContent).toBe('October 2026');
    await waitFor(() =>
      expect(
        calendar.querySelector('[data-calendar-day="2026-10-31"]')!.getAttribute('data-status'),
      ).not.toBe('loading'),
    );
    await user().click(scope.getByRole('button', { name: t.calendar.current }));
    expect(scope.getByRole('heading', { level: 3 }).textContent).toBe('November 2026');
    // Weekday headers follow the Monday week start.
    expect(calendar.querySelector('thead th span')!.textContent).toBe('Mon');
  });

  it('shows Solar Hijri months with Persian digits and a Saturday week in fa', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderView('fa');
    const calendar = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-history-calendar]');
      if (!el) throw new Error('no calendar');
      return el;
    });
    const scope = within(calendar);
    expect(scope.getByRole('heading', { level: 3 }).textContent).toBe('۱۴۰۵ آذر');
    expect(calendar.querySelector('thead th span')!.textContent).toBe('شنبه');
    expect(calendar.querySelector('[data-calendar-day="2026-11-22"]')!.textContent).toContain('۱');
    await user().click(
      scope.getByRole('button', { name: messages.fa.habits.detail.calendar.previous }),
    );
    expect(scope.getByRole('heading', { level: 3 }).textContent).toBe('۱۴۰۵ آبان');
  });

  it('edits a past day from the calendar; future days are inert', async () => {
    http.post.mockResolvedValue({});
    renderView();
    const target = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-calendar-day="2026-11-26"]');
      if (!el || el.getAttribute('data-status') === 'loading') throw new Error('not loaded');
      return el;
    });
    expect(target.getAttribute('data-status')).toBe('missed');
    expect(target.getAttribute('aria-label')).toContain('Missed');
    const future = document.querySelector<HTMLElement>('[data-calendar-day="2026-11-29"]')!;
    expect(future.getAttribute('aria-disabled')).toBe('true');
    await user().click(target);
    await user().click(await screen.findByRole('button', { name: t.calendar.markDone }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(
        `/habits/${HABIT_ID}/check-ins`,
        expect.objectContaining({ localDate: '2026-11-26', action: 'set', value: 1 }),
      ),
    );
  });

  it('renders an accessible heatmap: grid, labelled cells, keyboard, legend and summary', async () => {
    renderView();
    const grid = await screen.findByRole('grid', {
      name: t.heatmap.label.replace('{habit}', 'Stretch'),
    });
    const cells = within(grid)
      .getAllByRole('gridcell')
      .filter((c) => c.hasAttribute('data-heat-date'));
    expect(cells).toHaveLength(366);
    const todayCell = grid.querySelector<HTMLElement>(`[data-heat-date="${TODAY}"]`)!;
    expect(todayCell.tabIndex).toBe(0);
    expect(cells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
    expect(grid.querySelector('[data-heat-date="2026-11-26"]')!.getAttribute('aria-label')).toMatch(
      /^Thursday, November 26, 2026, (Completed|Missed)$/,
    );
    todayCell.focus();
    fireEvent.keyDown(todayCell, { key: 'ArrowLeft' });
    expect(document.activeElement?.getAttribute('data-heat-date')).toBe(addDays(TODAY, -7));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('data-heat-date')).toBe(addDays(TODAY, -8));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.getAttribute('data-heat-date')).toBe(TODAY);
    const legend = screen.getByRole('group', { name: t.heatmap.legend });
    for (const label of Object.values(t.heatmap.legendItems))
      expect(legend.textContent).toContain(label);
    expect(grid.querySelector('[data-heat="missed"]')).toBeTruthy();
    expect(document.querySelector('[data-heatmap-summary]')!.textContent).toMatch(/days completed/);
  });

  it('mirrors heatmap arrow keys in RTL', async () => {
    prefs = { ...prefs, locale: 'fa' };
    renderView('fa');
    const grid = await screen.findByRole('grid');
    const todayCell = grid.querySelector<HTMLElement>(`[data-heat-date="${TODAY}"]`)!;
    todayCell.focus();
    fireEvent.keyDown(todayCell, { key: 'ArrowRight' });
    expect(document.activeElement?.getAttribute('data-heat-date')).toBe(addDays(TODAY, -7));
  });

  it('draws the trends as SVG with a data table alternative', async () => {
    renderView();
    const weekly = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-trend="weekly"]');
      if (!el) throw new Error('no chart');
      return el;
    });
    expect(within(weekly).getByRole('img')).toBeTruthy();
    expect(weekly.querySelectorAll('rect')).toHaveLength(1); // the week with no judged day has no bar
    const table = within(weekly).getByRole('table', { hidden: true });
    expect(within(table).getAllByRole('row', { hidden: true })).toHaveLength(3);
    expect(table.textContent).toContain('50%');
  });

  it('adds a private note (validated) and lists it', async () => {
    const created: HabitNote = {
      id: '00000000-0000-7000-8000-000000000010',
      habitId: HABIT_ID,
      localDate: null,
      body: 'Felt easier today',
      version: 1,
      createdAt: '2026-11-28T08:00:00.000Z',
      updatedAt: '2026-11-28T08:00:00.000Z',
    };
    http.post.mockImplementation(async () => {
      notes = [created];
      return created;
    });
    renderView();
    expect(await screen.findByText(t.notes.empty)).toBeTruthy();
    const box = screen.getByLabelText(t.notes.label);
    await user().click(screen.getByRole('button', { name: t.notes.add }));
    expect(await screen.findByText(t.notes.errors.required)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user().type(box, 'Felt easier today');
    await user().click(screen.getByRole('button', { name: t.notes.add }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/habits/${HABIT_ID}/notes`, {
        body: 'Felt easier today',
        localDate: null,
      }),
    );
    const item = await waitFor(() => {
      const el = document.querySelector(`[data-note="${created.id}"]`);
      if (!el) throw new Error('not listed');
      return el;
    });
    expect(item.textContent).toContain('Felt easier today');
    expect(item.textContent).toContain(t.notes.general);
  });

  it('lists the activity, newest first, in words', async () => {
    renderView();
    const list = await screen.findByRole('list', { name: t.activity.listLabel });
    const items = within(list).getAllByRole('listitem');
    expect(items[0]!.textContent).toContain('Marked Friday, November 27, 2026 done');
    expect(items[1]!.textContent).toContain('Habit created, starting Tuesday, September 1, 2026');
  });

  it('shows the not-found state for a missing or foreign habit (404)', async () => {
    http.get.mockImplementation(async (path: string) => {
      if (path === '/account/preferences') return prefs;
      throw new ApiError('NOT_FOUND', 'Habit not found.', { status: 404 });
    });
    renderView();
    expect(await screen.findByRole('heading', { level: 2, name: t.notFound.title })).toBeTruthy();
    expect(screen.getByRole('link', { name: t.notFound.back }).getAttribute('href')).toBe(
      '/en/habits',
    );
  });
});
