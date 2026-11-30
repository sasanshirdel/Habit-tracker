// @vitest-environment jsdom
import type { PlannerBlock, PlannerView as Plan, Task, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import {
  blockLengthFor,
  conflictsByBlock,
  formatMinute,
  fromTimeInput,
  gridRange,
  keyboardStep,
  laneOf,
  parsePlannerView,
  toTimeInput,
  unscheduledTasks,
  weekDates,
  weekdayOrder,
} from '@/lib/planner/grid';
import { PlannerView } from './planner-view';

// Backlog P4-07 (ADR-0045): the planner screen — week and day grids, the tray, keyboard moves
// mirrored in RTL with live-region announcements and focus back on the block, rollback on 409,
// conflicts in words, the schedule dialog — and the pure grid helpers.

const nav = vi.hoisted(() => ({ replace: vi.fn(), query: 'view=week&date=2030-01-07' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => '/planner',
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

const MON = '2030-01-07';
const TUE = '2030-01-08';
const B1 = '00000000-0000-4000-8000-0000000000b1';
const B2 = '00000000-0000-4000-8000-0000000000b2';
const T1 = '00000000-0000-4000-8000-0000000000a1';
const T2 = '00000000-0000-4000-8000-0000000000a2';

const block = (over: Partial<PlannerBlock> = {}): PlannerBlock => ({
  id: B1,
  date: MON,
  startMinute: 600,
  endMinute: 660,
  kind: 'focus',
  title: 'Deep work',
  notes: null,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  taskId: null,
  task: null,
  version: 2,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

const task = (over: Partial<Task> = {}): Task => ({
  id: T1,
  parentId: null,
  categoryId: null,
  goalId: null,
  goal: null,
  title: 'Write report',
  notes: null,
  status: 'todo',
  priority: 'high',
  urgent: null,
  important: null,
  quadrant: null,
  startDate: null,
  dueDate: null,
  estimatedMinutes: 50,
  actualMinutes: null,
  completedAt: null,
  tags: [],
  checklist: [],
  recurrence: null,
  reminders: [],
  subtasks: { total: 0, completed: 0 },
  version: 1,
  archivedAt: null,
  deletedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

let plan: Plan;
const days = (dates: string[]) =>
  dates.map((date, i) => ({
    date,
    weekday: i + 1,
    startMinute: 540,
    endMinute: 1020,
    availableMinutes: 480,
    plannedMinutes: 0,
    freeMinutes: 480,
    overCapacity: false,
  }));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  globalThis.CSS ??= { escape: (s: string) => s } as unknown as typeof CSS;
});

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.replace.mockReset();
  nav.query = 'view=week&date=2030-01-07';
  const prefs: UserPreferences = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  const week = Array.from({ length: 7 }, (_, i) => `2030-01-${String(7 + i).padStart(2, '0')}`);
  plan = {
    from: week[0]!,
    to: week[6]!,
    today: MON,
    timeZone: 'UTC',
    days: days(week),
    blocks: [
      block(),
      block({ id: B2, title: 'Call', kind: 'event', startMinute: 630, endMinute: 690, version: 1 }),
    ],
    conflicts: [{ type: 'overlap', date: MON, blockIds: [B1, B2] }],
    availability: {
      isDefault: true,
      days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        startMinute: 540,
        endMinute: 1020,
      })),
    },
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/planner') return plan;
    if (path === '/tasks') {
      return {
        data: [task(), task({ id: T2, title: 'Done thing', status: 'completed' })],
        truncated: false,
      };
    }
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
          <PlannerView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

/** The first rendered grip of a block (the week board renders before the phone day board). */
const handleOf = (id: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-planner-handle="${id}"]`);
    if (!el) throw new Error('no handle');
    return el;
  });

describe('planner helpers', () => {
  it('weeks follow the user week start; weekday order too', () => {
    expect(weekDates('2030-01-09', 'monday')[0]).toBe('2030-01-07');
    expect(weekDates('2030-01-09', 'saturday')[0]).toBe('2030-01-05');
    expect(weekDates('2030-01-09', 'sunday')[0]).toBe('2030-01-06');
    expect(weekdayOrder('saturday')).toEqual([6, 7, 1, 2, 3, 4, 5]);
    expect(parsePlannerView('day')).toBe('day');
    expect(parsePlannerView('nope')).toBe('week');
  });

  it('formats times in the locale digits and parses time inputs', () => {
    expect(formatMinute(570, 'en')).toBe('09:30');
    expect(formatMinute(570, 'fa')).toBe('۰۹:۳۰');
    expect(formatMinute(1440, 'en')).toBe('24:00');
    expect(toTimeInput(1440)).toBe('23:59');
    expect(fromTimeInput('07:45')).toBe(465);
    expect(fromTimeInput('')).toBeNull();
    expect(fromTimeInput('25:00')).toBeNull();
  });

  it('mirrors left/right in RTL; up/down are quarter hours', () => {
    expect(keyboardStep('ArrowRight', 'ltr')).toEqual({ minutes: 0, days: 1 });
    expect(keyboardStep('ArrowLeft', 'rtl')).toEqual({ minutes: 0, days: 1 });
    expect(keyboardStep('ArrowRight', 'rtl')).toEqual({ minutes: 0, days: -1 });
    expect(keyboardStep('ArrowUp', 'rtl')).toEqual({ minutes: -15, days: 0 });
    expect(keyboardStep('Tab', 'ltr')).toBeNull();
  });

  it('grid range, lanes, lengths, conflicts per block and the tray', () => {
    expect(
      gridRange([{ startMinute: 480, endMinute: 1290 }], [{ startMinute: 390, endMinute: 420 }]),
    ).toEqual({
      startMinute: 360,
      endMinute: 1320,
    });
    const lanes = laneOf([
      block(),
      block({ id: B2, startMinute: 630 }),
      block({ id: 'c', startMinute: 660, endMinute: 700 }),
    ]);
    expect([lanes.get(B1), lanes.get(B2), lanes.get('c')]).toEqual([0, 1, 0]);
    expect(blockLengthFor({ estimatedMinutes: 50 })).toBe(60);
    expect(blockLengthFor({ estimatedMinutes: null })).toBe(30);
    expect(blockLengthFor({ estimatedMinutes: 2000 })).toBe(480);
    expect(conflictsByBlock([{ type: 'overlap', date: MON, blockIds: [B1, B2] }]).get(B2)).toEqual([
      'overlap',
    ]);
    expect(
      unscheduledTasks([task(), task({ id: T2, status: 'completed' })], [{ taskId: null }]).map(
        (t) => t.id,
      ),
    ).toEqual([T1]);
    expect(unscheduledTasks([task()], [{ taskId: T1 }])).toEqual([]);
  });
});

describe('PlannerView', () => {
  it('shows the week with conflicts in words and the open tasks in the tray', async () => {
    renderView();
    expect(await screen.findByText('Conflicts · 1 conflict')).toBeTruthy();
    expect(screen.getByText(/Overlap: Deep work, Call/)).toBeTruthy();
    const badges = document.querySelectorAll('[data-planner-conflict="overlap"]');
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0]!.textContent).toContain('Overlap');
    expect(screen.getAllByText('Write report').length).toBeGreaterThan(0);
    expect(screen.queryByText('Done thing')).toBeNull();
    expect(http.get).toHaveBeenCalledWith(
      '/planner',
      expect.objectContaining({ query: { from: MON, to: '2030-01-13' } }),
    );
  });

  it.each([
    ['en', 'ArrowRight'],
    ['fa', 'ArrowLeft'],
  ] as const)(
    '%s: moves a block by keyboard (a day with %s, 15 min down) and keeps focus',
    async (locale, key) => {
      http.patch.mockImplementation(async () =>
        block({ date: TUE, startMinute: 615, endMinute: 675, version: 3 }),
      );
      renderView(locale);
      const handle = await handleOf(B1);
      const live = document.querySelector('[data-planner-live]') as HTMLElement;
      act(() => handle.focus());
      fireEvent.keyDown(handle, { key: ' ' });
      expect(handle.getAttribute('aria-pressed')).toBe('true');
      expect(live.textContent).toContain(locale === 'en' ? 'Picked up' : 'برداشته شد');
      fireEvent.keyDown(handle, { key });
      fireEvent.keyDown(handle, { key: 'ArrowDown' });
      expect(
        document.querySelector(`[data-planner-day="${TUE}"] [data-planner-ghost]`),
      ).toBeTruthy();
      fireEvent.keyDown(handle, { key: 'Enter' });
      await waitFor(() =>
        expect(http.patch).toHaveBeenCalledWith(`/planner/blocks/${B1}`, {
          date: TUE,
          startMinute: 615,
          endMinute: 675,
          expectedVersion: 2,
        }),
      );
      expect(live.textContent).toContain(locale === 'en' ? 'Dropped' : 'گذاشته شد');
      await waitFor(() =>
        expect(document.activeElement?.getAttribute('data-planner-handle')).toBe(B1),
      );
    },
  );

  it('schedules a tray task by keyboard and focuses the new block', async () => {
    http.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => {
      const created = block({
        id: 'new',
        kind: 'task',
        taskId: T1,
        title: 'Write report',
        version: 1,
        ...body,
      });
      plan = { ...plan, blocks: [...plan.blocks, created] };
      return created;
    });
    renderView();
    const handle = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-planner-task-handle="${T1}"]`);
      if (!el) throw new Error('no tray handle');
      return el;
    });
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: ' ' });
    expect(document.querySelector(`[data-planner-day="${MON}"] [data-planner-ghost]`)).toBeTruthy();
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'Enter' });
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/planner/blocks', {
        kind: 'task',
        taskId: T1,
        date: MON,
        startMinute: 555,
        endMinute: 615,
      }),
    );
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-planner-handle')).toBe('new'),
    );
  });

  it('Escape cancels a keyboard move', async () => {
    renderView();
    const handle = await handleOf(B1);
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'Escape' });
    expect(handle.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('[data-planner-live]')!.textContent).toContain('cancelled');
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('rolls a move back when the block changed elsewhere (409)', async () => {
    http.patch.mockRejectedValue(new ApiError('VERSION_CONFLICT', 'stale', { status: 409 }));
    renderView();
    const handle = await handleOf(B1);
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: ' ' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: ' ' });
    expect(await screen.findByText(/changed elsewhere/)).toBeTruthy();
  });

  it('schedules a tray task with the dialog', async () => {
    http.post.mockImplementation(async (_path: string, body: Record<string, unknown>) =>
      block({ id: 'new', kind: 'task', taskId: T1, title: 'Write report', ...body }),
    );
    renderView();
    const buttons = await screen.findAllByRole('button', { name: 'Schedule “Write report”…' });
    await userEvent.click(buttons[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Schedule “Write report”');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/planner/blocks', {
        date: MON,
        startMinute: 540,
        endMinute: 600,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
        notes: null,
        kind: 'task',
        taskId: T1,
      }),
    );
  });

  it('day view shows one day; fa uses Persian digits', async () => {
    nav.query = 'view=day&date=2030-01-07';
    renderView('fa');
    await handleOf(B1);
    expect(document.querySelectorAll('[data-planner-day]').length).toBe(1);
    expect(document.body.textContent).toContain('۱۰:۰۰');
  });
});
