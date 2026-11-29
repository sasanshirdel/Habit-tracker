// @vitest-environment jsdom
import type { GoalLinks } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { GoalLinksPanel } from './goal-links';
import type { GoalDisplay } from './goal-milestones';

// Backlog P4-03 (ADR-0042): the goal page's linked habits and tasks — the completion count from
// the API, link (picker of unlinked items), unlink, tick off a task, add a linked task, archived
// goals read-only — in en and fa.

vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={`/en${href}`} {...props} />
  ),
}));

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const t = messages.en.goals.links;
const GOAL_ID = '00000000-0000-4000-8000-000000000a01';
const H1 = '00000000-0000-4000-8000-0000000000c1';
const H2 = '00000000-0000-4000-8000-0000000000c2';
const T1 = '00000000-0000-4000-8000-0000000000d1';
const T2 = '00000000-0000-4000-8000-0000000000d2';
let links: GoalLinks;

const display = (over: Partial<GoalDisplay> = {}): GoalDisplay => ({
  locale: 'en',
  calendar: 'gregorian',
  today: '2026-11-28',
  unit: null,
  measurable: false,
  readOnly: false,
  amountOf: (value) => String(value),
  ...over,
});

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
});

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  links = {
    goalId: GOAL_ID,
    habits: [
      {
        id: H1,
        name: 'Run',
        type: 'binary',
        icon: null,
        color: 'teal',
        version: 3,
        archivedAt: null,
      },
    ],
    tasks: [
      {
        id: T1,
        title: 'Buy shoes',
        status: 'completed',
        priority: 'medium',
        dueDate: '2026-12-01',
        subtasks: { total: 2, completed: 1 },
        version: 4,
        archivedAt: null,
      },
      {
        id: T2,
        title: 'Register',
        status: 'todo',
        priority: 'high',
        dueDate: null,
        subtasks: { total: 0, completed: 0 },
        version: 1,
        archivedAt: null,
      },
    ],
    taskCounts: { total: 2, completed: 1 },
    truncated: false,
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === `/goals/${GOAL_ID}/links`) return links;
    if (path === '/habits') {
      return {
        data: [{ habit: { id: H2, name: 'Stretch', version: 2 } }],
        page: { nextCursor: null, hasMore: false, limit: 100 },
      };
    }
    if (path === '/tasks') return { data: [], truncated: false };
    throw new Error(`unexpected GET ${path}`);
  });
  http.patch.mockResolvedValue({});
  http.post.mockResolvedValue({});
});
afterEach(cleanup);

function renderWith(locale: Locale = 'en', over: Partial<GoalDisplay> = {}) {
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
          <GoalLinksPanel
            goalId={GOAL_ID}
            goalTitle="Run a marathon"
            display={display({ locale, ...over })}
          />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('goal links panel', () => {
  it('lists linked habits and tasks with the API’s completion count', async () => {
    renderWith();
    expect(await screen.findByText('Run')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Run' }).getAttribute('href')).toBe(`/en/habits/${H1}`);
    expect(document.querySelector('[data-task-count]')!.textContent).toBe('1 of 2 tasks done');
    expect(screen.getByRole('progressbar', { name: t.tasks.progressLabel })).toBeTruthy();
    expect(screen.getByText('1/2 subtasks')).toBeTruthy();
    const done = document.querySelector<HTMLInputElement>(`[data-linked-task="${T1}"] input`)!;
    expect(done.checked).toBe(true);
  });

  it('unlinks with goalId null and the item’s version', async () => {
    renderWith();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Unlink “Run” from this goal' }),
    );
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/habits/${H1}`, {
        goalId: null,
        expectedVersion: 3,
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Unlink “Register” from this goal' }));
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${T2}`, { goalId: null, expectedVersion: 1 }),
    );
  });

  it('links an unlinked habit from the picker', async () => {
    renderWith();
    await userEvent.click(await screen.findByRole('button', { name: t.habits.link }));
    const dialog = await screen.findByRole('dialog', { name: 'Link a habit to “Run a marathon”' });
    expect(http.get).toHaveBeenCalledWith(
      '/habits',
      expect.objectContaining({
        query: { goalId: 'none', limit: 100 },
      }),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stretch' }));
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/habits/${H2}`, {
        goalId: GOAL_ID,
        expectedVersion: 2,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows an empty task picker, ticks off a task and adds a linked task', async () => {
    renderWith();
    await userEvent.click(await screen.findByRole('button', { name: t.tasks.link }));
    expect(await screen.findByText(t.tasks.pickerEmpty)).toBeTruthy();
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('checkbox', { name: 'Mark “Register” done' }));
    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledWith(`/tasks/${T2}`, {
        status: 'completed',
        expectedVersion: 1,
      }),
    );

    await userEvent.click(screen.getByRole('button', { name: t.tasks.add }));
    expect(await screen.findByText(t.tasks.titleError)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText(t.tasks.newLabel), '  Book the race ');
    await userEvent.click(screen.getByRole('button', { name: t.tasks.add }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/tasks', { title: 'Book the race', goalId: GOAL_ID }),
    );
  });

  it('archived goals are read-only; empty lists explain themselves', async () => {
    links = { ...links, habits: [], tasks: [], taskCounts: { total: 0, completed: 0 } };
    renderWith('en', { readOnly: true });
    expect(await screen.findByText(t.habits.empty)).toBeTruthy();
    expect(screen.getByText(t.tasks.empty)).toBeTruthy();
    expect(screen.queryByRole('button', { name: t.habits.link })).toBeNull();
    expect(screen.queryByLabelText(t.tasks.newLabel)).toBeNull();
    expect(document.querySelector('[data-task-count]')).toBeNull();
  });

  it('renders in Persian', async () => {
    renderWith('fa');
    const fa = messages.fa.goals.links;
    expect(await screen.findByRole('heading', { name: fa.habits.title })).toBeTruthy();
    expect(document.querySelector('[data-task-count]')!.textContent).toBe('۱ از ۲ کار انجام شده');
    expect(screen.getByRole('button', { name: fa.tasks.link })).toBeTruthy();
  });
});
