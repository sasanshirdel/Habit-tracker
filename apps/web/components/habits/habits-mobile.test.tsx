// @vitest-environment jsdom
import { addDays } from '@habit/habit-engine';
import type { HabitCheckInResult, HabitWeek } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  SWIPE_THRESHOLD,
  dayProgress,
  periodOfDay,
  selectedIndexOf,
  swipeStep,
} from '@/lib/habits/mobile';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { HabitsView } from './habits-view';
import { FROM, TODAY, day, habitRow, week } from './test-fixtures';

// Backlog P3-08 (ADR-0036): the phone layout — layout switch, week strip (buttons, day selection,
// swipe mirrored in RTL), habit cards (one-tap toggle with rollback, value sheet, skip/clear).

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: { get: http.get, post: http.post, patch: http.patch, delete: http.delete },
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

let current: HabitWeek;
let wide = false;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  // jsdom has no PointerEvent: a MouseEvent with a pointer id and type is enough for React.
  if (typeof globalThis.PointerEvent === 'undefined') {
    class TestPointerEvent extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? 'touch';
      }
    }
    globalThis.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  }
});

beforeEach(() => {
  // P3-10: these suites cover the screen after onboarding (skipped); onboarding.test.tsx covers it.
  localStorage.setItem('habit:onboarding', 'skipped');
  wide = false;
  window.matchMedia = vi.fn((query: string) => ({
    matches: wide,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  for (const fn of Object.values(http)) fn.mockReset();
  http.get.mockImplementation(async (path: string, options?: { query?: { start?: string } }) => {
    if (path === '/habits/week') {
      const start = options?.query?.start;
      if (!start || start === current.from) return current;
      return shifted(current, start);
    }
    if (path === '/habit-categories')
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    if (path === '/goals') return { data: [], truncated: false };
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(cleanup);

/** The same habits in another week (days moved, nothing recorded). */
function shifted(w: HabitWeek, from: string): HabitWeek {
  return {
    ...w,
    from,
    to: addDays(from, 6),
    habits: w.habits.map((row) => ({
      ...row,
      days: row.days.map((d, i) =>
        day(addDays(from, i), { versionId: d.versionId, timing: 'past', status: 'missed' }),
      ),
      recordVersions: row.days.map(() => null),
    })),
  };
}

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
          <HabitsView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
  return queryClient;
}

const weekStarts = () =>
  http.get.mock.calls
    .filter(([path]) => path === '/habits/week')
    .map(([, options]) => (options as { query?: { start?: string } }).query?.start ?? null);

const strip = () => document.querySelector<HTMLElement>('[data-week-strip]')!;
const cardOf = (name: string) =>
  document.querySelector<HTMLElement>(
    `[data-habit-card="${current.habits.find((r) => r.habit.name === name)!.habit.id}"]`,
  )!;
const actionOf = (name: string) =>
  cardOf(name).querySelector<HTMLButtonElement>('[data-card-action]')!;

function swipe(dx: number, dy = 0) {
  const target = strip();
  fireEvent.pointerDown(target, { pointerId: 7, clientX: 200, clientY: 100, pointerType: 'touch' });
  fireEvent.pointerUp(target, {
    pointerId: 7,
    clientX: 200 + dx,
    clientY: 100 + dy,
    pointerType: 'touch',
  });
}

const resultFor = (date: string, over: Parameters<typeof day>[1], version: number | null) =>
  ({
    replayed: false,
    checkIn: {} as HabitCheckInResult['checkIn'],
    occurrence: version === null ? null : ({ version } as HabitCheckInResult['occurrence']),
    day: day(date, over),
    period: null,
  }) as HabitCheckInResult;

describe('mobile helpers', () => {
  it('swipes follow the finger and mirror in RTL', () => {
    const far = SWIPE_THRESHOLD + 10;
    expect(swipeStep(-far, 0, 'ltr')).toBe('next');
    expect(swipeStep(far, 0, 'ltr')).toBe('previous');
    expect(swipeStep(far, 0, 'rtl')).toBe('next');
    expect(swipeStep(-far, 0, 'rtl')).toBe('previous');
    // Short drags, taps and mostly vertical moves (page scrolling) change nothing.
    expect(swipeStep(SWIPE_THRESHOLD - 1, 0, 'ltr')).toBeNull();
    expect(swipeStep(far, far, 'ltr')).toBeNull();
    expect(swipeStep(0, 0, 'rtl')).toBeNull();
  });

  it('selects the picked day, else today, else the last day of a past week', () => {
    const w = week([habitRow('Read')]);
    expect(selectedIndexOf(w, null)).toBe(5); // Saturday 2026-11-28
    expect(selectedIndexOf(w, 2)).toBe(2);
    expect(selectedIndexOf({ ...w, from: '2026-11-16', to: '2026-11-22' }, null)).toBe(6);
    expect(selectedIndexOf(week([]), null)).toBe(5);
  });

  it('counts a day’s progress over scheduled habits only', () => {
    const rows = [
      habitRow('A', 'binary', { days: [{ status: 'completed' }] }),
      habitRow('B', 'binary', { days: [{ status: 'missed' }] }),
      habitRow('C', 'binary', { days: [{ status: 'skipped' }] }),
      habitRow('D', 'binary', { days: [{ status: 'not_scheduled', scheduleState: 'off' }] }),
    ];
    expect(dayProgress(rows, 0)).toEqual({ completed: 1, scheduled: 2 });
  });

  it('finds the frequency period of the selected day', () => {
    const row = habitRow('Gym', 'frequency', { days: [{ period: 0 }, { period: 1 }] });
    row.periods = [
      { kind: 'week', from: '2026-11-16', to: '2026-11-23', completed: 1, target: 3 },
      { kind: 'week', from: '2026-11-24', to: '2026-11-30', completed: 2, target: 3 },
    ] as unknown as typeof row.periods;
    expect(periodOfDay(row, 0)?.completed).toBe(1);
    expect(periodOfDay(row, 1)?.completed).toBe(2);
  });
});

describe('layout switch', () => {
  it('renders the cards below md and the matrix from md', async () => {
    current = week([habitRow('Read')]);
    renderView();
    expect(await screen.findByRole('group', { name: 'Days of the week' })).toBeTruthy();
    expect(document.querySelector('[data-habit-matrix]')).toBeNull();
    expect(document.querySelector('[data-habits-view]')!.getAttribute('data-habits-view')).toBe(
      'cards',
    );
    cleanup();
    wide = true;
    renderView();
    expect(await screen.findByRole('grid')).toBeTruthy();
    expect(document.querySelector('[data-week-strip]')).toBeNull();
  });
});

describe('week strip', () => {
  it('shows seven days, marks today and selects it; tapping a day shows that day', async () => {
    current = week([
      habitRow('Read', 'binary', {
        days: [{ status: 'completed', record: { value: 1, skipped: false } }],
      }),
    ]);
    renderView();
    const group = await screen.findByRole('group', { name: 'Days of the week' });
    const days = within(group).getAllByRole('button');
    expect(days).toHaveLength(7);
    const today = days[5]!;
    expect(today.getAttribute('aria-current')).toBe('date');
    expect(today.getAttribute('aria-pressed')).toBe('true');
    expect(today.getAttribute('aria-label')).toBe('Saturday, November 28, 2026: 0 of 1 done');
    expect(actionOf('Read').dataset.date).toBe(TODAY);

    await userEvent.click(days[0]!);
    expect(days[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(actionOf('Read').dataset.date).toBe(FROM);
    expect(actionOf('Read').dataset.status).toBe('completed');
  });

  it('previous/next buttons change the week; next stops at the current week', async () => {
    current = week([habitRow('Read')]);
    renderView();
    const next = await screen.findByRole('button', { name: 'Next week' });
    expect((next as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    await waitFor(() => expect(weekStarts()).toContain(addDays(FROM, -7)));
    await waitFor(() =>
      expect(document.querySelector('[data-week-range]')!.getAttribute('data-week-range')).toBe(
        addDays(FROM, -7),
      ),
    );
    // The same weekday stays selected in the previous week.
    expect(actionOf('Read').dataset.date).toBe(addDays(TODAY, -7));
    expect(screen.getByRole('button', { name: 'This week' })).toBeTruthy();
  });

  it('LTR: swiping right shows the previous week; swiping left on this week does nothing', async () => {
    current = week([habitRow('Read')]);
    renderView('en');
    await screen.findByRole('group', { name: 'Days of the week' });
    swipe(-120);
    swipe(20); // a tap-sized move
    swipe(120, 200); // vertical scroll
    expect(weekStarts().filter((s) => s !== null)).toEqual([]);
    swipe(120);
    await waitFor(() => expect(weekStarts()).toContain(addDays(FROM, -7)));
  });

  it('RTL: the swipe mirrors — swiping left shows the previous week, right goes forward again', async () => {
    current = week([habitRow('خواندن')]);
    renderView('fa');
    const group = await screen.findByRole('group', { name: messages.fa.habits.mobile.days });
    // Persian digits in the strip.
    expect(group.textContent).toMatch(/[۰-۹]/);
    swipe(120); // towards the inline start in RTL = next: blocked on the current week
    expect(weekStarts().filter((s) => s !== null)).toEqual([]);
    swipe(-120);
    await waitFor(() => expect(weekStarts()).toContain(addDays(FROM, -7)));
    await waitFor(() =>
      expect(document.querySelector('[data-week-range]')!.getAttribute('data-week-range')).toBe(
        addDays(FROM, -7),
      ),
    );
    swipe(120);
    await waitFor(() =>
      expect(document.querySelector('[data-week-range]')!.getAttribute('data-week-range')).toBe(
        FROM,
      ),
    );
  });

  it('a swipe that ends on a day does not also select it', async () => {
    current = week([habitRow('Read')]);
    renderView();
    const group = await screen.findByRole('group', { name: 'Days of the week' });
    const first = within(group).getAllByRole('button')[0]!;
    fireEvent.pointerDown(first, { pointerId: 3, clientX: 100, clientY: 10 });
    fireEvent.pointerUp(first, { pointerId: 3, clientX: 220, clientY: 12 });
    fireEvent.click(first);
    await waitFor(() => expect(weekStarts()).toContain(addDays(FROM, -7)));
    expect(first.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('habit cards', () => {
  it('one tap completes a yes/no habit (optimistic, persisted)', async () => {
    current = week([habitRow('Read')]);
    let resolve!: (value: HabitCheckInResult) => void;
    http.post.mockImplementation(() => new Promise((r) => (resolve = r)));
    renderView();
    await screen.findByRole('group', { name: 'Days of the week' });
    const toggle = screen.getByRole('button', { name: 'Mark Read done' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(toggle);
    expect(actionOf('Read').dataset.status).toBe('completed');
    const [path, body] = http.post.mock.calls[0]!;
    expect(path).toBe(`/habits/${current.habits[0]!.habit.id}/check-ins`);
    expect(body).toMatchObject({ localDate: TODAY, action: 'set', value: 1 });
    resolve(resultFor(TODAY, { status: 'completed', record: { value: 1, skipped: false } }, 1));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Mark Read done' }).getAttribute('aria-pressed'),
      ).toBe('true'),
    );
    expect(cardOf('Read').querySelector('[data-card-status]')!.textContent).toBe('Completed');
  });

  it('rolls the card back and explains when the API refuses', async () => {
    current = week([habitRow('Read')]);
    http.post.mockRejectedValue(new ApiError('DATE_NOT_TRACKED', 'nope', { status: 422 }));
    renderView();
    await screen.findByRole('group', { name: 'Days of the week' });
    await userEvent.click(screen.getByRole('button', { name: 'Mark Read done' }));
    await waitFor(() => expect(actionOf('Read').dataset.status).toBe('due'));
    expect(await screen.findByText(messages.en.habits.toast.checkInFailed)).toBeTruthy();
  });

  it('records an amount in the bottom sheet', async () => {
    current = week([
      habitRow('Water', 'numeric', {
        unit: 'glasses',
        target: { comparison: 'at_least', value: 8 },
      }),
    ]);
    http.post.mockImplementation(async () => {
      // The refetch after the check-in reads the recorded value.
      const row = current.habits[0]!;
      const days = row.days.slice();
      days[5] = day(TODAY, {
        versionId: row.currentVersionId,
        record: { value: 5, skipped: false },
      });
      current = { ...current, habits: [{ ...row, days }] };
      return resultFor(TODAY, { status: 'due', record: { value: 5, skipped: false } }, 1);
    });
    renderView();
    await screen.findByRole('group', { name: 'Days of the week' });
    await userEvent.click(screen.getByRole('button', { name: 'Record Water' }));
    const sheet = await screen.findByRole('dialog');
    expect(sheet.hasAttribute('data-value-sheet')).toBe(true);
    const input = within(sheet).getByRole('textbox');
    await userEvent.type(input, '5');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]![1]).toMatchObject({ action: 'set', value: 5 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cardOf('Water').textContent).toContain('5 of 8 glasses'));
  });

  it('skips and clears a day from the card menu; future days are inert', async () => {
    current = week([
      habitRow('Read', 'binary', {
        days: [{}, { status: 'completed', record: { value: 1, skipped: false } }],
      }),
    ]);
    http.post.mockResolvedValue(resultFor(TODAY, { status: 'skipped' }, 1));
    renderView();
    const group = await screen.findByRole('group', { name: 'Days of the week' });
    await userEvent.click(screen.getByRole('button', { name: 'More for Read' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Skip this day' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]![1]).toMatchObject({ localDate: TODAY, action: 'skip' });

    const days = within(group).getAllByRole('button');
    await userEvent.click(days[1]!);
    await userEvent.click(screen.getByRole('button', { name: 'More for Read' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Clear this day' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    expect(http.post.mock.calls[1]![1]).toMatchObject({ localDate: '2026-11-24', action: 'clear' });

    await userEvent.click(days[6]!); // Sunday, tomorrow
    const toggle = screen.getByRole('button', { name: 'Mark Read done' });
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(toggle);
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  it('opens the create dialog from the New habit button', async () => {
    current = week([habitRow('Read')]);
    renderView();
    await screen.findByRole('group', { name: 'Days of the week' });
    await userEvent.click(screen.getByRole('button', { name: 'New habit' }));
    expect(
      await screen.findByRole('heading', { name: messages.en.habits.form.createTitle }),
    ).toBeTruthy();
  });
});
