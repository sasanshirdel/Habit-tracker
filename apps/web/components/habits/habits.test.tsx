// @vitest-environment jsdom
import type { HabitCheckInResult, HabitWeek } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { nextPosition } from './habit-matrix';
import { HabitsView } from './habits-view';
import { TODAY, day, habitRow, week } from './test-fixtures';

// Backlog P3-07 (ADR-0035): the weekly habit matrix — cells per status, one-tap toggles, the
// value editor, optimistic updates with rollback, the keyboard grid in LTR and RTL, the dialog.

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: { get: http.get, post: http.post, patch: http.patch, delete: http.delete },
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const t = messages.en.habits;
let current: HabitWeek;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  // P3-10: these suites cover the screen after onboarding (skipped); onboarding.test.tsx covers it.
  localStorage.setItem('habit:onboarding', 'skipped');
  for (const fn of Object.values(http)) fn.mockReset();
  http.get.mockImplementation(async (path: string) => {
    if (path === '/habits/week') return current;
    if (path === '/habit-categories')
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    if (path === '/goals') return { data: [], truncated: false };
    throw new Error(`unexpected GET ${path}`);
  });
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
          <HabitsView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
  return queryClient;
}

const cell = (habit: string, date: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-habit-row="${current.habits.find((r) => r.habit.name === habit)!.habit.id}"] [data-date="${date}"]`,
  )!;

const resultFor = (
  date: string,
  over: Partial<HabitCheckInResult['day']>,
  version: number | null,
) =>
  ({
    replayed: false,
    checkIn: {} as HabitCheckInResult['checkIn'],
    occurrence: version === null ? null : ({ version } as HabitCheckInResult['occurrence']),
    day: day(date, over),
    period: null,
  }) as HabitCheckInResult;

describe('weekly matrix cells', () => {
  it('shows every status with its own look and an accessible name (not colour alone)', async () => {
    const statuses = [
      { status: 'completed', record: { value: 1, skipped: false } },
      { status: 'missed' },
      { status: 'skipped', record: { value: null, skipped: true } },
      { status: 'paused', scheduleState: 'paused' },
      { status: 'not_scheduled', scheduleState: 'off' },
      { status: 'due' },
      { status: 'due', timing: 'future' },
    ] as const;
    current = week([
      habitRow('Read', 'binary', { days: statuses.map((s) => ({ ...s })) }),
      habitRow('Water', 'numeric', {
        unit: 'glasses',
        target: { comparison: 'at_least', value: 8 },
        days: [
          { scheduleState: 'inactive', status: 'not_scheduled', inactiveReason: 'before_start' },
          {},
          {},
          {},
          {},
          {
            status: 'due',
            record: { value: 4, skipped: false },
            progress: {
              value: 4,
              target: { comparison: 'at_least', value: 8 },
              met: false,
              partial: true,
              percent: 50,
            },
          },
        ],
      }),
    ]);
    renderView();
    await screen.findByRole('grid');
    const looks = [...document.querySelectorAll('[data-habit-row] [data-status]')]
      .slice(0, 7)
      .map((el) => el.getAttribute('data-status'));
    expect(looks).toEqual([
      'completed',
      'missed',
      'skipped',
      'paused',
      'not_scheduled',
      'due',
      'upcoming',
    ]);
    expect(cell('Read', '2026-11-23').getAttribute('aria-label')).toContain(t.status.completed);
    expect(cell('Read', '2026-11-23').getAttribute('aria-pressed')).toBe('true');
    expect(cell('Read', '2026-11-29').getAttribute('aria-disabled')).toBe('true');
    expect(cell('Water', '2026-11-23').getAttribute('data-status')).toBe('untracked');
    expect(cell('Water', '2026-11-23').getAttribute('aria-disabled')).toBe('true');
    const partial = cell('Water', TODAY);
    expect(partial.getAttribute('data-status')).toBe('progress');
    expect(partial.getAttribute('aria-label')).toBe(
      `Water, Saturday, November 28, 2026, ${t.status.progress}, 4 of 8 glasses`,
    );
    // Stats: streak and 30-day rate; the week summary.
    expect(screen.getAllByText('2 days')).toHaveLength(2);
    expect(screen.getAllByText('75% in 30 days')).toHaveLength(2);
    expect(screen.getByText('This week: 4 of 10 scheduled check-ins done')).toBeTruthy();
  });

  it('one tap marks a yes/no day done at once and keeps the API’s answer', async () => {
    current = week([habitRow('Read')]);
    let resolve!: (value: HabitCheckInResult) => void;
    http.post.mockImplementation(() => new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    await user.click(cell('Read', TODAY));
    // Optimistic: completed before the API answered.
    expect(cell('Read', TODAY).getAttribute('data-status')).toBe('completed');
    const [path, body] = http.post.mock.calls[0]!;
    expect(path).toBe(`/habits/${current.habits[0]!.habit.id}/check-ins`);
    expect(body).toMatchObject({
      localDate: TODAY,
      action: 'set',
      value: 1,
      expectedVersion: null,
    });
    expect(body.operationId).toMatch(/^[0-9a-f-]{36}$/);
    await act(async () =>
      resolve(resultFor(TODAY, { status: 'completed', record: { value: 1, skipped: false } }, 1)),
    );
    await waitFor(() => expect(cell('Read', TODAY).getAttribute('aria-pressed')).toBe('true'));
  });

  it('rolls the cell back and shows the localized reason when the API refuses', async () => {
    current = week([habitRow('Read')]);
    http.post.mockRejectedValue(new ApiError('DATE_NOT_TRACKED', 'nope', { status: 422 }));
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    await user.click(cell('Read', '2026-11-27'));
    await screen.findByText(messages.en.apiErrors.DATE_NOT_TRACKED);
    expect(cell('Read', '2026-11-27').getAttribute('data-status')).toBe('due');
  });

  it('a version conflict refetches the week and says so', async () => {
    current = week([habitRow('Read')]);
    http.post.mockRejectedValue(new ApiError('VERSION_CONFLICT', 'changed', { status: 409 }));
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    const reads = http.get.mock.calls.filter(([p]) => p === '/habits/week').length;
    await user.click(cell('Read', TODAY));
    await screen.findByText(messages.en.apiErrors.VERSION_CONFLICT);
    await waitFor(() =>
      expect(http.get.mock.calls.filter(([p]) => p === '/habits/week').length).toBeGreaterThan(
        reads,
      ),
    );
  });

  it('records an amount in the value editor, and a duration as h:mm', async () => {
    current = week([
      habitRow('Water', 'numeric', {
        unit: 'glasses',
        target: { comparison: 'at_least', value: 8 },
      }),
      habitRow('Meditate', 'duration', { target: { comparison: 'at_least', value: 900 } }),
    ]);
    http.post.mockImplementation(
      async (_path: string, body: { localDate: string; value: number }) =>
        resultFor(
          body.localDate,
          { status: 'completed', record: { value: body.value, skipped: false } },
          1,
        ),
    );
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    await user.click(cell('Water', TODAY));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Target: at least 8 glasses')).toBeTruthy();
    const input = within(dialog).getByLabelText('Amount (glasses)');
    await user.type(input, 'abc');
    await user.click(within(dialog).getByRole('button', { name: t.editor.save }));
    expect(within(dialog).getByText(t.editor.invalidNumber)).toBeTruthy();
    await user.clear(input);
    await user.type(input, '۱۰'); // Persian digits are accepted
    await user.click(within(dialog).getByRole('button', { name: t.editor.save }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]![1]).toMatchObject({ action: 'set', value: 10 });
    // Focus returns to the cell when the editor closes.
    await waitFor(() => expect(document.activeElement).toBe(cell('Water', TODAY)));

    await user.click(cell('Meditate', TODAY));
    const editor = await screen.findByRole('dialog');
    await user.type(within(editor).getByLabelText(t.editor.duration), '1:30');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    expect(http.post.mock.calls[1]![1]).toMatchObject({ action: 'set', value: 5400 });
  });

  it('skips and clears from the editor; Escape closes it', async () => {
    current = week([
      habitRow('Water', 'numeric', {
        target: { comparison: 'at_least', value: 8 },
        days: [{}, {}, {}, {}, { record: { value: 9, skipped: false }, status: 'completed' }],
      }),
    ]);
    http.post.mockResolvedValue(resultFor('2026-11-27', { status: 'skipped' }, 2));
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    await user.click(cell('Water', '2026-11-27'));
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(cell('Water', '2026-11-27'));
    const editor = await screen.findByRole('dialog');
    await user.click(within(editor).getByRole('button', { name: t.editor.clear }));
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    expect(http.post.mock.calls[0]![1]).toMatchObject({ action: 'clear', expectedVersion: 1 });
  });
});

describe('keyboard grid', () => {
  it('moves by arrows (mirrored in RTL), Home/End and Ctrl+Home/End', () => {
    const at = { row: 1, column: 3 };
    expect(nextPosition('ArrowRight', at, 4, 'ltr')).toEqual({ row: 1, column: 4 });
    expect(nextPosition('ArrowRight', at, 4, 'rtl')).toEqual({ row: 1, column: 2 });
    expect(nextPosition('ArrowLeft', at, 4, 'rtl')).toEqual({ row: 1, column: 4 });
    expect(nextPosition('ArrowDown', at, 4, 'ltr')).toEqual({ row: 2, column: 3 });
    expect(nextPosition('ArrowUp', { row: 0, column: 3 }, 4, 'ltr')).toEqual({ row: 0, column: 3 });
    expect(nextPosition('Home', at, 4, 'ltr')).toEqual({ row: 1, column: 0 });
    expect(nextPosition('End', at, 4, 'ltr', true)).toEqual({ row: 3, column: 7 });
    expect(nextPosition('ArrowRight', { row: 0, column: 7 }, 4, 'ltr')).toEqual({
      row: 0,
      column: 7,
    });
    expect(nextPosition('x', at, 4, 'ltr')).toBeNull();
  });

  it.each(['en', 'fa'] as const)('has one tab stop and follows the arrows (%s)', async (locale) => {
    current = week([habitRow('Read'), habitRow('Walk')]);
    http.post.mockResolvedValue(resultFor(TODAY, { status: 'skipped' }, 1));
    const user = userEvent.setup();
    renderView(locale);
    const grid = await screen.findByRole('grid');
    expect(grid.querySelectorAll('[data-cell][tabindex="0"]')).toHaveLength(1);
    const start = grid.querySelector<HTMLElement>('[data-cell="0:1"]')!;
    start.focus();
    const forward = locale === 'fa' ? '{ArrowLeft}' : '{ArrowRight}';
    await user.keyboard(forward);
    expect(document.activeElement?.getAttribute('data-cell')).toBe('0:2');
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement?.getAttribute('data-cell')).toBe('1:2');
    await user.keyboard('{End}');
    expect(document.activeElement?.getAttribute('data-cell')).toBe('1:7');
    await user.keyboard('{Home}');
    expect(document.activeElement?.getAttribute('data-cell')).toBe('1:0');
    // The actions button is in the grid but arrows do not open its menu.
    expect(screen.queryByRole('menu')).toBeNull();
    expect(grid.querySelectorAll('[data-cell][tabindex="0"]')).toHaveLength(1);
    expect(grid.querySelector('[data-cell="1:0"]')!.getAttribute('tabindex')).toBe('0');
    // S skips the focused day; Space toggles it.
    grid.querySelector<HTMLElement>('[data-cell="0:6"]')!.focus();
    await user.keyboard('s');
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]![1]).toMatchObject({ localDate: TODAY, action: 'skip' });
  });
});

describe('habits screen', () => {
  it('shows the empty state with "Create your first habit"', async () => {
    current = week([], { summary: { scheduled: 0, completed: 0, rate: null } });
    renderView();
    expect(await screen.findByRole('heading', { name: t.empty.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: t.empty.action })).toBeTruthy();
  });

  it('navigates weeks (next disabled in the current week)', async () => {
    current = week([habitRow('Read')]);
    const user = userEvent.setup();
    renderView();
    await screen.findByRole('grid');
    expect((screen.getByRole('button', { name: t.week.next }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole('button', { name: t.week.previous }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith(
        '/habits/week',
        expect.objectContaining({ query: { start: '2026-11-16', categoryId: undefined } }),
      ),
    );
  });

  it('validates the create dialog and sends the shared create body', async () => {
    current = week([]);
    http.post.mockResolvedValue({
      habit: { id: 'x' },
      scheduleVersions: [],
      currentVersionId: null,
    });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: t.empty.action }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.name)).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByLabelText(t.form.name));

    await user.type(within(dialog).getByLabelText(t.form.name), 'Drink water');
    await user.selectOptions(within(dialog).getByLabelText(t.form.type), 'numeric');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.targetValue)).toBeTruthy();
    await user.type(within(dialog).getByLabelText(t.form.target), '8');
    await user.type(within(dialog).getByLabelText(t.form.unitOptional), 'glasses');
    await user.selectOptions(within(dialog).getByLabelText(t.form.schedule), 'weekdays');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.weekdays)).toBeTruthy();
    await user.click(within(dialog).getByLabelText('Mon'));
    await user.click(within(dialog).getByLabelText('Thu'));
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    await waitFor(() => expect(http.post).toHaveBeenCalledWith('/habits', expect.anything()));
    expect(http.post.mock.calls[0]![1]).toMatchObject({
      name: 'Drink water',
      type: 'numeric',
      unit: 'glasses',
      target: { comparison: 'at_least', value: 8 },
      schedule: { kind: 'weekdays', daysOfWeek: [1, 4] },
      graceDays: 0,
      startsOn: TODAY,
      color: 'teal',
      icon: 'check',
    });
  });
});
