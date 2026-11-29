// @vitest-environment jsdom
import type { Goal, GoalProgress, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chartLayout,
  moved,
  parseMilestoneAmount,
  parseProgressAmount,
} from '@/lib/goals/progress';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { GoalDetailView } from './goal-detail-view';

// Backlog P4-02 (ADR-0041): progress summary, chart + table, the record form, milestones (tick,
// reorder, add, delete) and the append-only history (correct, void) on the goal page, in en and fa.

vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  Link: ({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={`/en${href}`} {...props} />
  ),
}));

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const t = messages.en.goals;
const GOAL_ID = '00000000-0000-4000-8000-000000000a01';
const M1 = '00000000-0000-4000-8000-0000000000b1';
const M2 = '00000000-0000-4000-8000-0000000000b2';
const E1 = '00000000-0000-4000-8000-0000000000e1';
const E2 = '00000000-0000-4000-8000-0000000000e2';
let prefs: UserPreferences;
let one: Goal;
let view: GoalProgress;

const goal = (over: Partial<Goal> = {}): Goal => ({
  id: GOAL_ID,
  categoryId: null,
  type: 'numeric',
  customType: null,
  title: 'Run 100 km',
  description: null,
  successCriteria: null,
  targetValue: 100,
  targetUnit: 'km',
  startDate: '2026-11-01',
  targetDate: null,
  priority: 'medium',
  status: 'in_progress',
  visibility: 'private',
  completedAt: null,
  version: 5,
  archivedAt: null,
  deletedAt: null,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-02T08:00:00.000Z',
  ...over,
});

const progress = (over: Partial<GoalProgress> = {}): GoalProgress => ({
  goalId: GOAL_ID,
  goalVersion: 5,
  summary: {
    measure: 'amount',
    current: 25,
    target: 100,
    unit: 'km',
    fraction: 0.25,
    percent: 25,
    reached: false,
    milestonesDone: 1,
    milestonesTotal: 2,
    countingEntries: 2,
  },
  milestones: [
    {
      id: M1,
      title: 'First 10 km',
      description: null,
      targetDate: '2026-11-30',
      targetAmount: 10,
      done: true,
      completedAt: '2026-11-20T08:00:00.000Z',
      position: 0,
      amountReached: true,
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-11-20T08:00:00.000Z',
    },
    {
      id: M2,
      title: 'Half way',
      description: null,
      targetDate: null,
      targetAmount: 50,
      done: false,
      completedAt: null,
      position: 1,
      amountReached: false,
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-11-01T08:00:00.000Z',
    },
  ],
  entries: [
    {
      id: E2,
      kind: 'record',
      amount: 15,
      date: '2026-11-27',
      note: 'Long run',
      replacesId: null,
      replacedById: null,
      counts: true,
      createdAt: '2026-11-27T08:00:00.000Z',
    },
    {
      id: E1,
      kind: 'record',
      amount: 10,
      date: '2026-11-20',
      note: null,
      replacesId: null,
      replacedById: null,
      counts: true,
      createdAt: '2026-11-20T08:00:00.000Z',
    },
  ],
  series: [
    { date: '2026-11-20', total: 10 },
    { date: '2026-11-27', total: 25 },
  ],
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
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-28T08:00:00.000Z'));
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  prefs = {
    locale: 'en',
    timezone: 'Asia/Tehran',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  one = goal();
  view = progress();
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/habit-categories') {
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    }
    if (path === `/goals/${GOAL_ID}`) return one;
    if (path === `/goals/${GOAL_ID}/links`) {
      const none = { total: 0, completed: 0 };
      return { goalId: GOAL_ID, habits: [], tasks: [], taskCounts: none, truncated: false };
    }
    if (path === `/goals/${GOAL_ID}/progress`) return view;
    throw new Error(`unexpected GET ${path}`);
  });
  const next = () => progress({ goalVersion: 6 });
  http.post.mockImplementation(async () => next());
  http.patch.mockImplementation(async () => next());
  http.put.mockImplementation(async () => next());
  http.delete.mockImplementation(async () => next());
});
afterEach(cleanup);

function renderWith(locale: Locale = 'en') {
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
          <GoalDetailView goalId={GOAL_ID} />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('goal progress helpers', () => {
  it('parses amounts (Persian digits, setbacks), moves ids and lays out the chart', () => {
    expect(parseProgressAmount('12.5')).toBe(12.5);
    expect(parseProgressAmount('۱۲٫۵')).toBe(12.5);
    expect(parseProgressAmount('−3')).toBe(-3);
    expect(parseProgressAmount('0')).toBeNull();
    expect(parseProgressAmount('1.2345')).toBeNull();
    expect(parseProgressAmount('abc')).toBeNull();
    expect(parseMilestoneAmount('0')).toBe(0);
    expect(parseMilestoneAmount('-1')).toBeNull();
    expect(moved(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(moved(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(moved(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
    const layout = chartLayout(
      [
        { date: '2026-11-01', total: 0 },
        { date: '2026-11-02', total: 50 },
      ],
      100,
      100,
      100,
      0,
    );
    expect(layout.points.map((p) => [p.x, p.y])).toEqual([
      [0, 100],
      [100, 50],
    ]);
    expect(layout.targetY).toBe(0);
    expect(layout.zeroY).toBe(100);
    expect(chartLayout([{ date: '2026-11-01', total: 5 }], null, 100, 100, 0).points[0]!.x).toBe(
      50,
    );
  });
});

describe('goal page: progress, milestones, history', () => {
  it('shows the summary, the chart with its table, milestones and history', async () => {
    renderWith();
    const bar = await screen.findByRole('progressbar', { name: t.progress.summaryLabel });
    expect(bar.getAttribute('aria-valuenow')).toBe('25');
    expect(screen.getByText('25 km of 100 km')).toBeTruthy();
    const table = document.querySelector('[data-progress-table]')!;
    expect(within(table as HTMLElement).getAllByRole('row')).toHaveLength(4);
    expect(document.querySelectorAll('[data-chart-point]')).toHaveLength(2);
    const list = screen.getByRole('list', { name: t.milestones.listLabel });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(
      (screen.getByRole('checkbox', { name: 'Mark “First 10 km” done' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    const history = screen.getByRole('list', { name: t.progress.history.listLabel });
    expect(within(history).getByText('Long run')).toBeTruthy();
    expect(within(history).getByText('+15 km')).toBeTruthy();
  });

  it('records progress: validates first, then posts a record with the goal version', async () => {
    const user = userEvent.setup();
    renderWith();
    const form = (await screen.findByText(t.progress.form.title)).closest('form')!;
    await user.type(within(form).getByLabelText(t.progress.form.amount), 'x');
    await user.click(within(form).getByRole('button', { name: t.progress.form.submit }));
    expect(within(form).getByText(t.progress.form.errors.amount)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    const amount = within(form).getByLabelText(t.progress.form.amount);
    await user.clear(amount);
    await user.type(amount, '-2.5');
    await user.type(within(form).getByLabelText(t.progress.form.note), 'Rest week');
    await user.click(within(form).getByRole('button', { name: t.progress.form.submit }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/goals/${GOAL_ID}/progress-entries`, {
        kind: 'record',
        amount: -2.5,
        date: '2026-11-28',
        note: 'Rest week',
        expectedVersion: 5,
      }),
    );
  });

  it('ticks, reorders and deletes milestones', async () => {
    const user = userEvent.setup();
    renderWith();
    await user.click(await screen.findByRole('checkbox', { name: 'Mark “Half way” done' }));
    expect(http.patch).toHaveBeenCalledWith(`/goals/${GOAL_ID}/milestones/${M2}`, {
      done: true,
      expectedVersion: 5,
    });
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Move “Half way” up' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Move “Half way” up' }));
    expect(http.put).toHaveBeenCalledWith(`/goals/${GOAL_ID}/milestones/order`, {
      milestoneIds: [M2, M1],
      expectedVersion: 6,
    });
    expect(
      (screen.getByRole('button', { name: 'Move “First 10 km” up' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Delete “Half way”' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Delete “Half way”' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.milestones.confirmDelete }));
    await waitFor(() =>
      expect(http.delete).toHaveBeenCalledWith(`/goals/${GOAL_ID}/milestones/${M2}`, {
        query: { expectedVersion: 6 },
      }),
    );
  });

  it('adds a milestone through the dialog with shared validation', async () => {
    const user = userEvent.setup();
    renderWith();
    await user.click(await screen.findByRole('button', { name: t.milestones.add }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.milestones.form.create }));
    expect(within(dialog).getByText(t.milestones.form.errors.title)).toBeTruthy();
    await user.type(within(dialog).getByLabelText(t.milestones.form.title), 'Seventy');
    await user.type(within(dialog).getByLabelText(t.milestones.form.targetAmount), '70');
    await user.click(within(dialog).getByRole('button', { name: t.milestones.form.create }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/goals/${GOAL_ID}/milestones`, {
        title: 'Seventy',
        description: null,
        targetDate: null,
        targetAmount: 70,
        expectedVersion: 5,
      }),
    );
  });

  it('corrects and voids entries by appending new ones', async () => {
    const user = userEvent.setup();
    renderWith();
    const history = await screen.findByRole('list', { name: t.progress.history.listLabel });
    const first = within(history).getAllByRole('listitem')[0]!;
    await user.click(within(first).getByRole('button', { name: /^Void/ }));
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.progress.history.confirmVoid }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/goals/${GOAL_ID}/progress-entries`, {
        kind: 'void',
        replacesId: E2,
        expectedVersion: 5,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const second = within(
      screen.getByRole('list', { name: t.progress.history.listLabel }),
    ).getAllByRole('listitem')[1]!;
    await user.click(within(second).getByRole('button', { name: /^Correct/ }));
    dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(t.progress.form.amount);
    expect((amount as HTMLInputElement).value).toBe('10');
    await user.clear(amount);
    await user.type(amount, '12');
    await user.click(
      within(dialog).getByRole('button', { name: t.progress.history.saveCorrection }),
    );
    await waitFor(() =>
      expect(http.post).toHaveBeenLastCalledWith(`/goals/${GOAL_ID}/progress-entries`, {
        kind: 'correction',
        replacesId: E1,
        amount: 12,
        date: '2026-11-20',
        note: null,
        expectedVersion: 6,
      }),
    );
  });

  it('archived goals: no form and no actions; goals without a target use milestones', async () => {
    one = goal({ archivedAt: '2026-11-27T08:00:00.000Z' });
    renderWith();
    await screen.findByRole('progressbar', { name: t.progress.summaryLabel });
    expect(document.querySelector('[data-progress-form]')).toBeNull();
    expect(screen.queryByRole('button', { name: t.milestones.add })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Void/ })).toBeNull();
    expect(
      (screen.getByRole('checkbox', { name: 'Mark “Half way” done' }) as HTMLInputElement).disabled,
    ).toBe(true);
    cleanup();

    one = goal({ type: 'outcome', targetValue: null, targetUnit: null });
    view = progress({
      summary: {
        measure: 'milestones',
        current: null,
        target: null,
        unit: null,
        fraction: 0.5,
        percent: 50,
        reached: false,
        milestonesDone: 1,
        milestonesTotal: 2,
        countingEntries: 0,
      },
      entries: [],
      series: [],
    });
    renderWith();
    expect(await screen.findByText('1 of 2 milestones done')).toBeTruthy();
    expect(screen.getByText(t.progress.byMilestones)).toBeTruthy();
    expect(document.querySelector('[data-progress-form]')).toBeNull();
    expect(document.querySelector('[data-section="history"]')).toBeNull();
  });

  it('fa: Persian digits and Solar Hijri dates in milestones and history', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderWith('fa');
    const history = await screen.findByRole('list', {
      name: messages.fa.goals.progress.history.listLabel,
    });
    expect(history.textContent).toContain('آذر');
    expect(history.textContent).toContain('۱۴۰۵');
    expect(history.textContent).toContain('۱۵');
    const due = document.querySelector('[data-milestone-due]')!;
    expect(due.textContent).toContain('آذر');
  });
});
