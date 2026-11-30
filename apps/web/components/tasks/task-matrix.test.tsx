// @vitest-environment jsdom
import { localDateAt } from '@habit/habit-engine';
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
import {
  closedCount,
  groupByZone,
  matrixStep,
  showsUrgencyHint,
  zoneFlags,
  zoneOf,
} from '@/lib/tasks/matrix';
import { defaultTaskFormValues, taskChanges, taskRequestOf } from '@/lib/tasks/task-form';
import { parseTaskView } from '@/lib/tasks/views';
import { TasksView } from './tasks-view';

// Backlog P4-08 (ADR-0046): the Eisenhower matrix view — quadrants named in words, the
// unclassified tray, keyboard moves mirrored in RTL with announcements and focus return, "Move
// to…" for touch, optimistic flags with rollback on 409, phone tabs, the dialog toggles and the
// "due soon" hint that is never applied.

const nav = vi.hoisted(() => ({ replace: vi.fn(), view: 'matrix' }));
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

const ID = '00000000-0000-4000-8000-0000000000b1';
const ID2 = '00000000-0000-4000-8000-0000000000b2';
const ID3 = '00000000-0000-4000-8000-0000000000b3';
const TODAY = localDateAt(new Date(), 'UTC');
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
  urgent: true,
  important: true,
  quadrant: 'do_first',
  startDate: null,
  dueDate: null,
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
  createdAt: 'Fri 2026-11-20 11:30 AM (UTC+03:30)',
  updatedAt: 'Fri 2026-11-20 11:30 AM (UTC+03:30)',
  ...over,
});
const unclassified = { urgent: null, important: null, quadrant: null } as const;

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
  nav.view = 'matrix';
  const prefs: UserPreferences = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  list = {
    data: [
      task(),
      task({ id: ID2, title: 'Book flights', ...unclassified }),
      task({ id: ID3, title: 'Old chore', status: 'completed', ...unclassified }),
    ],
    truncated: false,
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/habit-categories') {
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    }
    if (path === '/task-tags') return { data: [] };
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

const zone = (z: string) =>
  document.querySelector<HTMLElement>(`[data-matrix-zone="${z}"]`) as HTMLElement;
const handleOf = (id: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-matrix-handle="${id}"]`);
    if (!el) throw new Error('no handle');
    return el;
  });

describe('matrix helpers', () => {
  it('reads the matrix view from the URL', () => {
    expect(parseTaskView('matrix')).toBe('matrix');
  });

  it('steps between quadrants with arrows that follow reading direction; Down reaches the tray', () => {
    expect(matrixStep('do_first', 'ArrowRight', 'ltr')).toBe('schedule');
    expect(matrixStep('do_first', 'ArrowLeft', 'rtl')).toBe('schedule');
    expect(matrixStep('schedule', 'ArrowRight', 'rtl')).toBe('do_first');
    expect(matrixStep('do_first', 'ArrowLeft', 'ltr')).toBeNull();
    expect(matrixStep('do_first', 'ArrowDown', 'ltr')).toBe('delegate');
    expect(matrixStep('eliminate', 'ArrowUp', 'ltr')).toBe('schedule');
    expect(matrixStep('eliminate', 'ArrowDown', 'ltr')).toBe('unclassified');
    expect(matrixStep('unclassified', 'ArrowUp', 'rtl')).toBe('delegate');
    expect(matrixStep('unclassified', 'ArrowRight', 'ltr')).toBeNull();
    expect(matrixStep('unclassified', 'ArrowDown', 'ltr')).toBeNull();
    expect(matrixStep('eliminate', 'Home', 'ltr')).toBe('do_first');
    expect(matrixStep('do_first', 'End', 'ltr')).toBe('unclassified');
    expect(matrixStep('do_first', 'x', 'ltr')).toBeNull();
  });

  it('groups open tasks by zone, leaves closed ones out, and maps zones to flags', () => {
    const groups = groupByZone(list.data);
    expect(groups.do_first.map((t) => t.id)).toEqual([ID]);
    expect(groups.unclassified.map((t) => t.id)).toEqual([ID2]);
    expect(closedCount(list.data)).toBe(1);
    expect(zoneOf(task(unclassified))).toBe('unclassified');
    expect(zoneFlags('delegate')).toEqual({ urgent: true, important: false });
    expect(zoneFlags('unclassified')).toEqual({ urgent: null, important: null });
  });

  it('hints "urgent?" only for open, not-yet-urgent tasks due within two days', () => {
    const plus = (days: number) =>
      new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    expect(showsUrgencyHint(task({ urgent: false, dueDate: plus(2) }), TODAY)).toBe(true);
    expect(showsUrgencyHint(task({ urgent: null, dueDate: plus(-3) }), TODAY)).toBe(true);
    expect(showsUrgencyHint(task({ urgent: false, dueDate: plus(3) }), TODAY)).toBe(false);
    expect(showsUrgencyHint(task({ urgent: true, dueDate: plus(0) }), TODAY)).toBe(false);
    expect(
      showsUrgencyHint(task({ urgent: false, dueDate: plus(0), status: 'completed' }), TODAY),
    ).toBe(false);
  });

  it('the form sends both flags or neither, and edits only when they change', () => {
    const base = { ...defaultTaskFormValues(), title: 'x' };
    expect(taskRequestOf(base, null)).toMatchObject({ urgent: null, important: null });
    expect(
      taskRequestOf({ ...base, classified: true, urgent: true, important: false }, null),
    ).toMatchObject({ urgent: true, important: false });
    expect(taskRequestOf({ ...base, classified: true, urgent: true }, 'parent')).toMatchObject({
      urgent: null,
      important: null,
    });
    const current = task();
    const same = taskRequestOf(
      {
        ...base,
        title: current.title,
        priority: 'high',
        classified: true,
        urgent: true,
        important: true,
      },
      null,
    );
    expect(taskChanges(current, same as never)).not.toHaveProperty('urgent');
    const cleared = taskRequestOf({ ...base, title: current.title, priority: 'high' }, null);
    expect(taskChanges(current, cleared as never)).toMatchObject({ urgent: null, important: null });
  });
});

describe('Eisenhower matrix view', () => {
  it('names every quadrant and the tray in words, and counts tasks left out', async () => {
    renderView();
    await waitFor(() => expect(within(zone('do_first')).getByText('Write report')).toBeTruthy());
    const q = messages.en.tasks.quadrants;
    const hints = messages.en.tasks.quadrantHints;
    for (const z of ['do_first', 'schedule', 'delegate', 'eliminate', 'unclassified'] as const) {
      expect(within(zone(z)).getByRole('heading', { level: 2 }).textContent).toContain(q[z]);
      expect(within(zone(z)).getByText(hints[z])).toBeTruthy();
    }
    expect(within(zone('unclassified')).getByText('Book flights')).toBeTruthy();
    expect(screen.queryByText('Old chore')).toBeNull();
    expect(document.querySelector('[data-matrix-closed]')?.textContent).toContain('1 completed');
    // Phone tabs: one per zone; choosing one selects it.
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(5);
    await userEvent.click(tabs[4]!);
    expect(tabs[4]!.getAttribute('aria-selected')).toBe('true');
  });

  it.each([
    ['en', 'ArrowRight'],
    ['fa', 'ArrowLeft'],
  ] as const)('%s: moves a card by keyboard, announces it and keeps focus', async (locale, key) => {
    http.patch.mockImplementation(async () => {
      const moved = task({ urgent: false, important: true, quadrant: 'schedule', version: 4 });
      list = { data: list.data.map((t) => (t.id === ID ? moved : t)), truncated: false };
      return moved;
    });
    renderView(locale);
    const handle = await handleOf(ID);
    const live = document.querySelector('[data-matrix-live]') as HTMLElement;
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: ' ' });
    expect(handle.getAttribute('aria-pressed')).toBe('true');
    expect(live.textContent).toContain(locale === 'en' ? 'Picked up' : 'برداشته شد');
    fireEvent.keyDown(handle, { key });
    expect(zone('schedule').className).toContain('border-accent');
    expect(live.textContent).toContain(messages[locale].tasks.quadrants.schedule);
    fireEvent.keyDown(handle, { key: 'Enter' });
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID}`, {
        urgent: false,
        important: true,
        expectedVersion: 3,
      }),
    );
    await waitFor(() => expect(within(zone('schedule')).getByText('Write report')).toBeTruthy());
    expect(live.textContent).toContain(locale === 'en' ? 'moved to' : 'منتقل شد');
    await waitFor(() =>
      expect(
        zone('schedule').contains(document.activeElement) &&
          (document.activeElement as HTMLElement).dataset.matrixHandle,
      ).toBe(ID),
    );
  });

  it('classifies a task from the tray by keyboard (Up from the tray = Delegate)', async () => {
    http.patch.mockResolvedValue(
      task({
        id: ID2,
        title: 'Book flights',
        urgent: true,
        important: false,
        quadrant: 'delegate',
      }),
    );
    renderView();
    const handle = await handleOf(ID2);
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    fireEvent.keyDown(handle, { key: 'Enter' });
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID2}`, {
        urgent: true,
        important: false,
        expectedVersion: 3,
      }),
    );
  });

  it('cancels a keyboard move with Escape', async () => {
    renderView();
    const handle = await handleOf(ID);
    fireEvent.keyDown(handle, { key: 'Enter' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'Escape' });
    expect(http.patch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-matrix-live]')?.textContent).toContain('Move cancelled');
  });

  it('moves with the menu (touch) and rolls back when the task changed elsewhere (409)', async () => {
    let answer: (value: unknown) => void = () => undefined;
    http.patch.mockImplementation(
      () =>
        new Promise((_, reject) => {
          answer = () => reject(new ApiError('VERSION_CONFLICT', 'changed', { status: 409 }));
        }),
    );
    renderView();
    await waitFor(() => expect(within(zone('do_first')).getByText('Write report')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: 'Actions for “Write report”' }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(
      expect.arrayContaining(['Schedule', 'Delegate', 'Eliminate', 'Unclassified']),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: /Unclassified/ }));
    expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID}`, {
      urgent: null,
      important: null,
      expectedVersion: 3,
    });
    // Optimistic: the card is in the tray before the API answers.
    await waitFor(() =>
      expect(within(zone('unclassified')).getByText('Write report')).toBeTruthy(),
    );
    act(() => answer(undefined));
    await waitFor(() => expect(within(zone('do_first')).getByText('Write report')).toBeTruthy());
    expect(await screen.findByText(messages.en.tasks.toast.conflict)).toBeTruthy();
  });

  it('shows "due soon — urgent?" without applying it', async () => {
    list = { data: [task({ ...unclassified, dueDate: TODAY })], truncated: false };
    renderView();
    await waitFor(() =>
      expect(within(zone('unclassified')).getByText('Write report')).toBeTruthy(),
    );
    expect(within(zone('unclassified')).getByText(messages.en.tasks.matrix.dueSoon)).toBeTruthy();
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('read-only for archived tasks: no handles', async () => {
    list = { data: [task({ archivedAt: 'Sun 2026-11-01 3:30 AM (UTC+03:30)' })], truncated: false };
    renderView();
    await screen.findByText('Write report');
    const state = document.querySelector('[data-task-filter="state"]') as HTMLSelectElement;
    await userEvent.selectOptions(state, 'archived');
    await waitFor(() => expect(document.querySelector('[data-matrix-handle]')).toBeNull());
  });
});

describe('task dialog: urgent / important toggles', () => {
  it('classifies an existing task and shows its quadrant and the due-soon hint', async () => {
    list = { data: [task({ ...unclassified, dueDate: TODAY })], truncated: false };
    http.patch.mockResolvedValue(task({ urgent: true, important: false, quadrant: 'delegate' }));
    renderView();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit “Write report”' }));
    const dialog = await screen.findByRole('dialog');
    const f = messages.en.tasks.form;
    expect(within(dialog).getByText(f.dueSoon)).toBeTruthy();
    expect(within(dialog).queryByLabelText(f.urgent)).toBeNull();
    await userEvent.click(within(dialog).getByLabelText(f.classify));
    await userEvent.click(within(dialog).getByLabelText(f.urgent));
    expect(within(dialog).getByText('Quadrant: Delegate')).toBeTruthy();
    // Ticking urgent answers the hint.
    expect(within(dialog).queryByText(f.dueSoon)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: f.save }));
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${ID}`, {
        urgent: true,
        important: false,
        expectedVersion: 3,
      }),
    );
  });

  it('creates a task in a quadrant', async () => {
    http.post.mockImplementation(async (_path: string, body: unknown) => ({
      ...task(),
      ...(body as object),
    }));
    renderView('fa');
    await screen.findByText('Write report');
    const f = messages.fa.tasks.form;
    await userEvent.click(screen.getByRole('button', { name: messages.fa.tasks.newTask }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(f.title), 'برنامهٔ سفر');
    await userEvent.click(within(dialog).getByLabelText(f.classify));
    await userEvent.click(within(dialog).getByLabelText(f.important));
    expect(within(dialog).getByText(`ربع: ${messages.fa.tasks.quadrants.schedule}`)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: f.create }));
    await waitFor(() => expect(http.post).toHaveBeenCalled());
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({ urgent: false, important: true });
  });
});
