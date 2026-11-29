// @vitest-environment jsdom
import type { Goal, GoalList, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  daysUntil,
  goalChanges,
  goalRequestOf,
  defaultGoalFormValues,
} from '@/lib/goals/goal-form';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { GoalDetailView } from './goal-detail-view';
import { GoalsView } from './goals-view';

// Backlog P4-01 (ADR-0039): the goals list (filters, sort, empty states, undelete), the create /
// edit dialog (shared schema, server field errors), the goal page (status change, archive,
// delete with confirmation, read-only archived goals, not found) in en and fa.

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

const t = messages.en.goals;
const GOAL_ID = '00000000-0000-4000-8000-000000000a01';
let prefs: UserPreferences;
let list: GoalList;
let one: Goal;

const goal = (over: Partial<Goal> = {}): Goal => ({
  id: GOAL_ID,
  categoryId: null,
  type: 'health',
  customType: null,
  title: 'Run a marathon',
  description: 'Spring race',
  successCriteria: 'Finish under 4 hours',
  targetValue: 42.195,
  targetUnit: 'km',
  startDate: '2026-11-01',
  targetDate: '2026-12-08',
  priority: 'high',
  status: 'in_progress',
  visibility: 'private',
  completedAt: null,
  version: 2,
  archivedAt: null,
  deletedAt: null,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-02T08:00:00.000Z',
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
  vi.setSystemTime(new Date('Sat 2026-11-28 11:30 AM (UTC+03:30)'));
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  push.mockReset();
  prefs = {
    locale: 'en',
    timezone: 'Asia/Tehran',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  one = goal();
  list = { data: [one], truncated: false };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/habit-categories')
      return {
        data: [{ id: '00000000-0000-4000-8000-000000000c01', name: 'Fitness' }],
        page: { nextCursor: null, hasMore: false, limit: 100 },
      };
    if (path === '/goals') return list;
    if (path === `/goals/${GOAL_ID}`) return one;
    if (path === `/goals/${GOAL_ID}/links`) {
      const none = { total: 0, completed: 0 };
      return { goalId: GOAL_ID, habits: [], tasks: [], taskCounts: none, truncated: false };
    }
    if (path === `/goals/${GOAL_ID}/progress`) {
      return {
        goalId: GOAL_ID,
        goalVersion: one.version,
        summary: {
          measure: 'amount',
          current: 0,
          target: one.targetValue,
          unit: one.targetUnit,
          fraction: 0,
          percent: 0,
          reached: false,
          milestonesDone: 0,
          milestonesTotal: 0,
          countingEntries: 0,
        },
        milestones: [],
        entries: [],
        series: [],
      };
    }
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(cleanup);

function renderWith(node: React.ReactNode, locale: Locale = 'en') {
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
          {node}
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('goal form helpers', () => {
  it('builds the body, sends only changes, counts days', () => {
    const values = { ...defaultGoalFormValues('2026-11-28'), title: 'X', targetValue: '۱۲' };
    expect(goalRequestOf(values)).toMatchObject({ targetValue: 12, customType: null });
    expect(goalRequestOf({ ...values, targetValue: '' }).targetUnit).toBeNull();
    const g = goal();
    expect(
      goalChanges(g, {
        title: g.title,
        description: g.description,
        type: g.type,
        customType: null,
        successCriteria: g.successCriteria,
        targetValue: g.targetValue,
        targetUnit: g.targetUnit,
        categoryId: null,
        startDate: g.startDate,
        targetDate: g.targetDate,
        priority: 'critical',
        status: g.status,
      }),
    ).toEqual({ priority: 'critical' });
    expect(daysUntil('2026-11-28', '2026-12-08')).toBe(10);
    expect(daysUntil('2026-11-28', '2026-11-27')).toBe(-1);
  });
});

describe('goals list', () => {
  it('shows each goal with status, priority, due date and days left; links to its page', async () => {
    renderWith(<GoalsView />);
    const card = await screen.findByText('Run a marathon');
    expect(card.closest('a')!.getAttribute('href')).toBe(`/en/goals/${GOAL_ID}`);
    const article = card.closest('article')!;
    expect(within(article).getByText(t.statuses.in_progress)).toBeTruthy();
    expect(within(article).getByText('High priority')).toBeTruthy();
    expect(within(article).getByText(/10 days left/)).toBeTruthy();
  });

  it('sends filters and sort to the API; empty states per list', async () => {
    const user = userEvent.setup();
    list = { data: [], truncated: false };
    renderWith(<GoalsView />);
    expect(await screen.findByText(t.empty.activeTitle)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText(t.filter.status), 'completed');
    await waitFor(() =>
      expect(http.get).toHaveBeenLastCalledWith(
        '/goals',
        expect.objectContaining({ query: expect.objectContaining({ status: 'completed' }) }),
      ),
    );
    expect(await screen.findByText(t.empty.filteredTitle)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t.filter.clear }));
    await user.selectOptions(screen.getByLabelText(t.filter.state), 'archived');
    await user.selectOptions(screen.getByLabelText(t.filter.sort), 'target_date');
    await waitFor(() =>
      expect(http.get).toHaveBeenLastCalledWith(
        '/goals',
        expect.objectContaining({
          query: expect.objectContaining({ state: 'archived', sort: 'target_date' }),
        }),
      ),
    );
    expect(await screen.findByText(t.empty.archivedTitle)).toBeTruthy();
  });

  it('undeletes a recently deleted goal', async () => {
    const user = userEvent.setup();
    list = { data: [goal({ deletedAt: '2026-11-27T08:00:00.000Z' })], truncated: false };
    http.post.mockResolvedValue(goal());
    renderWith(<GoalsView />);
    await user.click(await screen.findByRole('button', { name: t.actions.undelete }));
    expect(http.post).toHaveBeenCalledWith(`/goals/${GOAL_ID}/undelete`, undefined, {
      query: { expectedVersion: 2 },
    });
  });

  it('creates a goal: shared validation first, then the API; server field errors land on fields', async () => {
    const user = userEvent.setup();
    list = { data: [], truncated: false };
    renderWith(<GoalsView />);
    await user.click((await screen.findAllByRole('button', { name: t.newGoal }))[0]!);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.title)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();

    await user.type(within(dialog).getByLabelText(t.form.title), 'Learn Persian');
    await user.selectOptions(within(dialog).getByLabelText(t.form.type), 'custom');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.customType)).toBeTruthy();
    await user.type(within(dialog).getByLabelText(t.form.customType), 'Language');

    http.post.mockRejectedValueOnce(
      new ApiError('VALIDATION_FAILED', 'x', {
        status: 400,
        details: { issues: [{ field: 'body.targetDate', code: 'custom', message: 'x' }] },
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    expect(await within(dialog).findByText(t.form.errors.targetDate)).toBeTruthy();

    http.post.mockResolvedValueOnce(goal({ title: 'Learn Persian' }));
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(http.post).toHaveBeenLastCalledWith(
      '/goals',
      expect.objectContaining({
        title: 'Learn Persian',
        type: 'custom',
        customType: 'Language',
        priority: 'medium',
        status: 'not_started',
        startDate: '2026-11-28',
      }),
    );
  });
});

describe('goal page', () => {
  it('shows the goal and changes its status with the version last seen', async () => {
    const user = userEvent.setup();
    http.patch.mockResolvedValue(goal({ status: 'completed', version: 3 }));
    renderWith(<GoalDetailView goalId={GOAL_ID} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Run a marathon' })).toBeTruthy();
    expect(screen.getByText('Finish under 4 hours')).toBeTruthy();
    expect(screen.getByText('42.195 km')).toBeTruthy();
    expect(screen.getAllByText(t.private).length).toBeGreaterThan(0);
    await user.selectOptions(screen.getByLabelText(t.actions.statusLabel), 'completed');
    expect(http.patch).toHaveBeenCalledWith(`/goals/${GOAL_ID}`, {
      status: 'completed',
      expectedVersion: 2,
    });
  });

  it('archived goals are read-only; restore is offered', async () => {
    const user = userEvent.setup();
    one = goal({ archivedAt: '2026-11-27T08:00:00.000Z' });
    http.post.mockResolvedValue(goal());
    renderWith(<GoalDetailView goalId={GOAL_ID} />);
    expect(await screen.findByText(t.detail.archivedNote)).toBeTruthy();
    expect((screen.getByLabelText(t.actions.statusLabel) as HTMLSelectElement).disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: t.actions.edit }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: t.actions.restore }));
    expect(http.post).toHaveBeenCalledWith(`/goals/${GOAL_ID}/restore`, undefined, {
      query: { expectedVersion: 2 },
    });
  });

  it('deletes after confirmation and returns to the list', async () => {
    const user = userEvent.setup();
    http.delete.mockResolvedValue(undefined);
    renderWith(<GoalDetailView goalId={GOAL_ID} />);
    await user.click(await screen.findByRole('button', { name: t.actions.delete }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Delete “Run a marathon”?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: t.delete.confirm }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/goals'));
    expect(http.delete).toHaveBeenCalledWith(`/goals/${GOAL_ID}`, {
      query: { expectedVersion: 2 },
    });
  });

  it('a goal that is not yours is “not found”', async () => {
    http.get.mockImplementation(async (path: string) => {
      if (path === '/account/preferences') return prefs;
      throw new ApiError('NOT_FOUND', 'x', { status: 404 });
    });
    renderWith(<GoalDetailView goalId={GOAL_ID} />);
    expect(await screen.findByText(t.detail.notFound.title, { selector: 'h2' })).toBeTruthy();
  });

  it('fa: Solar Hijri dates and Persian labels', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderWith(<GoalDetailView goalId={GOAL_ID} />, 'fa');
    expect(
      (await screen.findAllByText(messages.fa.goals.statuses.in_progress)).length,
    ).toBeGreaterThan(0);
    const due = document.querySelector('[data-goal-target-date]')!;
    expect(due.textContent).toContain('آذر');
    expect(due.textContent).toContain('۱۴۰۵');
  });
});
