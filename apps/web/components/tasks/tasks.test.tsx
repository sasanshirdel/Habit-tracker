// @vitest-environment jsdom
import type { Task, TaskList, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { DEFAULT_TASK_FILTERS, taskListQuery } from '@/lib/tasks/queries';
import {
  addTagName,
  defaultTaskFormValues,
  moveItem,
  parseMinutes,
  taskChanges,
  taskRequestOf,
} from '@/lib/tasks/task-form';
import { presetOf, presetRule, upcomingDates, weekOrder } from '@/lib/tasks/recurrence';
import { agendaGroups, boardStep, isOverdue, parseTaskView } from '@/lib/tasks/views';
import { TasksView } from './tasks-view';

// Backlog P4-06 (ADR-0043): the task views — list, calendar agenda and kanban board (keyboard
// moves mirrored in RTL, optimistic status with rollback on 409, "Move to…"), the view in the URL,
// the debounced search, the create dialog (tags, checklist) and the pure helpers.

const nav = vi.hoisted(() => ({ replace: vi.fn(), view: '' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => '/tasks',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.view ? `view=${nav.view}` : ''),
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

const ID = '00000000-0000-4000-8000-0000000000a1';
const ID2 = '00000000-0000-4000-8000-0000000000a2';
let list: TaskList;

const task = (over: Partial<Task> = {}): Task => ({
  id: ID,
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
  dueDate: '2026-11-30',
  estimatedMinutes: null,
  actualMinutes: null,
  completedAt: null,
  tags: [],
  checklist: [],
  recurrence: null,
  reminders: [],
  subtasks: { total: 0, completed: 0 },
  version: 3,
  archivedAt: null,
  deletedAt: null,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-20T08:00:00.000Z',
  ...over,
});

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
  nav.view = '';
  const prefs: UserPreferences = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  list = {
    data: [task(), task({ id: ID2, title: 'Book flights', status: 'in_progress', dueDate: null })],
    truncated: false,
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/habit-categories') {
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    }
    if (path === '/task-tags') return { data: [{ id: 't1', name: 'work', taskCount: 1 }] };
    if (path === '/goals') return { data: [], truncated: false };
    if (path === '/tasks') return list;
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
          <TasksView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const column = (status: string) =>
  document.querySelector<HTMLElement>(`[data-board-column="${status}"]`) as HTMLElement;

describe('task view helpers', () => {
  it('reads the view from the URL', () => {
    expect(parseTaskView('board')).toBe('board');
    expect(parseTaskView('calendar')).toBe('calendar');
    expect(parseTaskView('nope')).toBe('list');
    expect(parseTaskView(null)).toBe('list');
  });

  it('moves between columns with arrows that follow reading direction', () => {
    expect(boardStep('todo', 'ArrowRight', 'ltr')).toBe('in_progress');
    expect(boardStep('todo', 'ArrowLeft', 'rtl')).toBe('in_progress');
    expect(boardStep('in_progress', 'ArrowRight', 'rtl')).toBe('todo');
    expect(boardStep('todo', 'ArrowLeft', 'ltr')).toBeNull();
    expect(boardStep('todo', 'End', 'ltr')).toBe('cancelled');
    expect(boardStep('cancelled', 'ArrowDown', 'ltr')).toBeNull();
    expect(boardStep('todo', 'x', 'ltr')).toBeNull();
  });

  it('groups the agenda: overdue, days in order, then no due date', () => {
    const groups = agendaGroups(
      [
        task({ id: 'a', dueDate: '2026-12-02' }),
        task({ id: 'b', dueDate: '2026-11-01' }),
        task({ id: 'c', dueDate: null }),
        task({ id: 'd', dueDate: '2026-11-01', status: 'completed' }),
        task({ id: 'e', dueDate: '2026-11-30' }),
      ],
      '2026-11-30',
    );
    expect(groups.map((g) => (g.kind === 'day' ? g.date : g.kind))).toEqual([
      'overdue',
      '2026-11-01',
      '2026-11-30',
      '2026-12-02',
      'none',
    ]);
    expect(isOverdue(task({ dueDate: '2026-11-01' }), '2026-11-30')).toBe(true);
    expect(isOverdue(task({ dueDate: '2026-11-01', status: 'cancelled' }), '2026-11-30')).toBe(
      false,
    );
  });

  it('builds the form body, sends only changes and edits lists', () => {
    const values = {
      ...defaultTaskFormValues(),
      title: 'X',
      estimatedMinutes: '۹۰',
      tags: ['b', 'a'],
      goalId: 'g',
    };
    expect(taskRequestOf(values, null)).toMatchObject({ estimatedMinutes: 90, goalId: 'g' });
    expect(taskRequestOf(values, ID).goalId).toBeNull();
    expect(parseMinutes('')).toBeNull();
    expect(parseMinutes('1.5')).toBeNaN();
    const t = task({
      tags: [
        { id: '1', name: 'a' },
        { id: '2', name: 'b' },
      ],
    });
    const body = { ...taskRequestOf({ ...defaultTaskFormValues(), title: t.title }, null) };
    const same = {
      ...body,
      status: t.status,
      priority: t.priority,
      dueDate: t.dueDate,
      notes: null,
      tags: ['b', 'a'],
      checklist: [],
    };
    expect(taskChanges(t, same as never)).toEqual({});
    expect(taskChanges(t, { ...same, priority: 'low' } as never)).toEqual({ priority: 'low' });
    expect(addTagName(['Work'], ' work ')).toEqual(['Work']);
    expect(addTagName(['Work'], 'home')).toEqual(['Work', 'home']);
    expect(moveItem(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a'], 0, 1)).toEqual(['a']);
  });

  it('sends top-level tasks only and orders a reversed due range', () => {
    const query = taskListQuery({
      ...DEFAULT_TASK_FILTERS,
      dueFrom: '2026-12-10',
      dueTo: '2026-12-01',
      q: '  rep ',
      tagId: 't1',
    });
    expect(query).toMatchObject({
      parentId: 'none',
      dueFrom: '2026-12-01',
      dueTo: '2026-12-10',
      q: 'rep',
      tagId: 't1',
      state: 'active',
    });
  });
});

describe('TasksView', () => {
  it('lists tasks and switches the view through the URL', async () => {
    renderView();
    expect(await screen.findByText('Write report')).toBeTruthy();
    expect(document.querySelector('[data-tasks-view="list"]')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Board/ }));
    expect(nav.replace).toHaveBeenCalledWith('/tasks?view=board', { scroll: false });
    await userEvent.click(screen.getByRole('button', { name: /List/ }));
    expect(nav.replace).toHaveBeenLastCalledWith('/tasks', { scroll: false });
  });

  it('shows the empty state', async () => {
    list = { data: [], truncated: false };
    renderView();
    expect(await screen.findByText(messages.en.tasks.empty.activeTitle)).toBeTruthy();
  });

  it('groups the calendar view by due date', async () => {
    // The fixture is due 2026-11-30: pin "today" before it (only `Date` is faked), or the task
    // moves to the overdue group once the real date passes it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
    try {
      nav.view = 'calendar';
      renderView();
      await screen.findByText('Write report');
      expect(document.querySelector('[data-agenda-group="2026-11-30"]')).not.toBeNull();
      expect(
        within(document.querySelector('[data-agenda-group="none"]') as HTMLElement).getByText(
          'Book flights',
        ),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('debounces the search into `q`', async () => {
    renderView();
    await screen.findByText('Write report');
    const calls = () =>
      http.get.mock.calls.filter(([path]) => path === '/tasks').map(([, opts]) => opts.query.q);
    await userEvent.type(screen.getByRole('searchbox'), 'rep');
    expect(calls()).not.toContain('re');
    await waitFor(() => expect(calls()).toContain('rep'));
    expect(calls()).not.toContain('r');
  });

  it.each([
    ['en', 'ArrowRight'],
    ['fa', 'ArrowLeft'],
  ] as const)('%s: moves a card by keyboard and announces it', async (locale, key) => {
    nav.view = 'board';
    http.patch.mockImplementation(async () => {
      const moved = task({ status: 'in_progress', version: 4 });
      list = { data: list.data.map((t) => (t.id === ID ? moved : t)), truncated: false };
      return moved;
    });
    renderView(locale);
    const handle = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-board-handle="${ID}"]`);
      if (!el) throw new Error('no handle');
      return el;
    });
    const live = document.querySelector('[data-board-live]') as HTMLElement;
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: ' ' });
    expect(handle.getAttribute('aria-pressed')).toBe('true');
    expect(live.textContent).toContain(locale === 'en' ? 'Picked up' : 'برداشته شد');
    fireEvent.keyDown(handle, { key });
    expect(column('in_progress').className).toContain('border-accent');
    fireEvent.keyDown(handle, { key: 'Enter' });
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID}`, {
        status: 'in_progress',
        expectedVersion: 3,
      }),
    );
    expect(within(column('in_progress')).getByText('Write report')).toBeTruthy();
    expect(live.textContent).toContain(locale === 'en' ? 'moved to' : 'منتقل شد');
  });

  it('cancels a keyboard move with Escape', async () => {
    nav.view = 'board';
    renderView();
    const handle = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-board-handle="${ID}"]`);
      if (!el) throw new Error('no handle');
      return el;
    });
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'Escape' });
    expect(http.patch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-board-live]')?.textContent).toContain('Move cancelled');
  });

  it('rolls a move back when the task changed elsewhere (409)', async () => {
    nav.view = 'board';
    let answer: (value: unknown) => void = () => undefined;
    http.patch.mockImplementation(
      () =>
        new Promise((_, reject) => {
          answer = () => reject(new ApiError('VERSION_CONFLICT', 'changed', { status: 409 }));
        }),
    );
    renderView();
    await waitFor(() => expect(within(column('todo')).getByText('Write report')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: 'Actions for “Write report”' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Completed/ }));
    // Optimistic: the card is in its new column before the API answers.
    await waitFor(() => expect(within(column('completed')).getByText('Write report')).toBeTruthy());
    act(() => answer(undefined));
    await waitFor(() => expect(within(column('todo')).getByText('Write report')).toBeTruthy());
    expect(await screen.findByText(messages.en.tasks.toast.conflict)).toBeTruthy();
  });

  it('creates a task with tags and a checklist', async () => {
    http.post.mockImplementation(async (_path: string, body: unknown) => ({
      ...task(),
      ...(body as object),
    }));
    renderView();
    await screen.findByText('Write report');
    await userEvent.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = await screen.findByRole('dialog');
    const f = messages.en.tasks.form;
    await userEvent.type(within(dialog).getByLabelText(f.title), 'Plan trip');
    await userEvent.type(within(dialog).getByLabelText(f.tags), 'travel{Enter}');
    await userEvent.type(within(dialog).getByLabelText(f.checklistNew), 'Passport{Enter}');
    await userEvent.type(within(dialog).getByLabelText(f.checklistNew), 'Visa{Enter}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move “Visa” up' }));
    await userEvent.type(within(dialog).getByLabelText(f.estimatedMinutes), '45');
    await userEvent.click(within(dialog).getByRole('button', { name: f.create }));
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    expect(http.post.mock.calls[0]?.[0]).toBe('/tasks');
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({
      title: 'Plan trip',
      tags: ['travel'],
      estimatedMinutes: 45,
      parentId: null,
      checklist: [
        { title: 'Visa', done: false },
        { title: 'Passport', done: false },
      ],
    });
  });

  it('creates a weekly repeating task with a reminder (P4-05)', async () => {
    http.post.mockImplementation(async (_path: string, body: unknown) => ({
      ...task(),
      ...(body as object),
    }));
    renderView();
    await screen.findByText('Write report');
    await userEvent.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = await screen.findByRole('dialog');
    const f = messages.en.tasks.form;
    const r = messages.en.tasks.repeat;
    await userEvent.type(within(dialog).getByLabelText(f.title), 'Water plants');
    expect(within(dialog).getByText(r.hint)).toBeTruthy();
    // 2026-12-07 is a Monday.
    fireEvent.change(within(dialog).getByLabelText(f.dueDate), { target: { value: '2026-12-07' } });
    await userEvent.selectOptions(within(dialog).getByLabelText(r.label), 'weekly');
    expect(dialog.querySelector('[data-repeat-summary]')?.textContent).toMatch(
      /^Every week on Monday · next: Mon, Dec 7, Mon, Dec 14,? and Mon, Dec 21$/,
    );
    await userEvent.selectOptions(within(dialog).getByLabelText(r.label), 'custom');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Thursday' }));
    await userEvent.selectOptions(within(dialog).getByLabelText(r.end), 'count');
    expect(dialog.querySelector('[data-repeat-summary]')?.textContent).toMatch(
      /^Every week on Monday and Thursday, 10 times/,
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: messages.en.tasks.reminders.add }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: f.create }));
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({
      title: 'Water plants',
      dueDate: '2026-12-07',
      recurrence: { frequency: 'weekly', weekdays: [1, 4], count: 10, interval: 1 },
      reminders: [{ kind: 'before_due', daysBefore: 0, time: '09:00' }],
    });
  });

  it('marks repeating tasks with a badge that names the rule', async () => {
    list = {
      data: [
        task({
          recurrence: {
            seriesId: ID2,
            rule: {
              frequency: 'monthly',
              interval: 1,
              weekdays: null,
              monthDays: null,
              ordinalWeekdays: [{ weekday: 5, ordinal: -1 }],
              month: null,
              weekStart: 'monday',
              calendar: 'gregorian',
              count: null,
              until: null,
            },
            anchorDate: '2026-11-27',
            occurrenceDate: '2026-11-27',
            active: true,
            nextOccurrenceDate: '2026-12-25',
            rrule: 'FREQ=MONTHLY;BYDAY=-1FR',
          },
        }),
      ],
      truncated: false,
    };
    renderView();
    await screen.findByText('Write report');
    const badge = document.querySelector('[data-task-recurring]');
    expect(badge?.textContent).toBe('Repeats: Every month on the last Friday');
  });

  it('shows a field error for an empty title', async () => {
    renderView();
    await screen.findByText('Write report');
    await userEvent.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: messages.en.tasks.form.create }),
    );
    expect(await within(dialog).findByText(messages.en.tasks.form.errors.title)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
  });

  it('edits an existing checklist live with the task version', async () => {
    const withItem = task({
      checklist: [{ id: 'c1', title: 'Outline', done: false }],
    });
    list = { data: [withItem], truncated: false };
    http.patch.mockImplementation(async () => ({
      ...withItem,
      version: 4,
      checklist: [{ id: 'c1', title: 'Outline', done: true }],
    }));
    renderView();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit “Write report”' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Outline' }));
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID}/checklist/c1`, {
        done: true,
        expectedVersion: 3,
      }),
    );
  });

  it('asks before deleting', async () => {
    http.delete.mockResolvedValue(undefined);
    renderView();
    await screen.findByText('Write report');
    await userEvent.click(screen.getByRole('button', { name: 'Actions for “Write report”' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog');
    expect(http.delete).not.toHaveBeenCalled();
    await userEvent.click(within(confirm).getByRole('button', { name: 'Delete task' }));
    await waitFor(() =>
      expect(http.delete).toHaveBeenCalledWith(`/tasks/${ID}`, {
        query: { expectedVersion: 3 },
      }),
    );
  });
});

describe('repeat helpers (P4-05)', () => {
  it('builds presets from the anchor in the user’s calendar and recognises them again', () => {
    // 2026-12-07: Monday, 16 Azar 1405, the 1st Monday of December and the 3rd Monday of Azar.
    expect(presetRule('monthly_weekday', '2026-12-07', 'gregorian')?.ordinalWeekdays).toEqual([
      { weekday: 1, ordinal: 1 },
    ]);
    expect(presetRule('monthly_day', '2026-12-07', 'solar_hijri')).toMatchObject({
      monthDays: [16],
      calendar: 'solar_hijri',
    });
    expect(presetRule('yearly', '2026-12-07', 'solar_hijri')).toMatchObject({ month: 9 });
    expect(presetRule('weekdays', '2026-12-07', 'solar_hijri')).toMatchObject({
      weekdays: [1, 2, 3, 6, 7],
      weekStart: 'saturday',
    });
    for (const preset of ['daily', 'weekdays', 'weekly', 'monthly_day', 'yearly'] as const) {
      expect(
        presetOf(presetRule(preset, '2026-12-07', 'gregorian'), '2026-12-07', 'gregorian'),
      ).toBe(preset);
    }
    expect(presetOf(null, '2026-12-07', 'gregorian')).toBe('none');
    const custom = { ...presetRule('weekly', '2026-12-07', 'gregorian')!, interval: 2 };
    expect(presetOf(custom, '2026-12-07', 'gregorian')).toBe('custom');
  });

  it('previews dates with the shared engine; weeks start on the right day', () => {
    expect(
      upcomingDates(presetRule('monthly_day', '2027-01-31', 'gregorian'), '2027-01-31'),
    ).toEqual(['2027-01-31', '2027-03-31', '2027-05-31']);
    expect(
      upcomingDates(
        { ...presetRule('weekly', '2026-12-07', 'gregorian')!, weekdays: [] },
        '2026-12-07',
      ),
    ).toEqual([]);
    expect(weekOrder('saturday')).toEqual([6, 7, 1, 2, 3, 4, 5]);
  });

  it('edits send recurrence and reminders only when they change', () => {
    const rule = presetRule('weekly', '2026-11-30', 'gregorian')!;
    const repeating = task({
      recurrence: {
        seriesId: ID2,
        rule,
        anchorDate: '2026-11-30',
        occurrenceDate: '2026-11-30',
        active: true,
        nextOccurrenceDate: '2026-12-07',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
      },
    });
    const body = (over: object) => ({
      ...taskRequestOf(
        {
          ...defaultTaskFormValues(),
          title: 'Write report',
          priority: 'high',
          dueDate: '2026-11-30',
        },
        null,
      ),
      notes: null,
      recurrence: rule,
      reminders: [],
      ...over,
    });
    expect(taskChanges(repeating, body({}) as never)).toEqual({});
    expect(taskChanges(repeating, body({ recurrence: null }) as never)).toEqual({
      recurrence: null,
    });
    expect(
      taskChanges(
        repeating,
        body({ reminders: [{ kind: 'before_due', daysBefore: 1, time: '08:00' }] }) as never,
      ),
    ).toEqual({ reminders: [{ kind: 'before_due', daysBefore: 1, time: '08:00' }] });
  });
});
