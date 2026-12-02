// @vitest-environment jsdom
import type { GeneratedReview, GeneratedReviewPayload } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { GeneratedReviews } from './generated-reviews';

// Backlog P6-06 (ADR-0060): the generated weekly and monthly reviews on the reviews page — the
// five sections with evidence tables, links to habits and goals, deleted items, the empty period,
// no review yet, loading and error, and Persian digits / Solar Hijri dates in fa.

vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api/api', () => ({ api: http }));

const H1 = '00000000-0000-4000-8000-0000000000a1';
const H2 = '00000000-0000-4000-8000-0000000000a2';
const G1 = '00000000-0000-4000-8000-0000000000b1';
const T1 = '00000000-0000-4000-8000-0000000000c1';

function payload(over: Partial<GeneratedReviewPayload> = {}): GeneratedReviewPayload {
  return {
    rulesVersion: 1,
    kind: 'weekly',
    period: { start: '2026-03-07', end: '2026-03-13' },
    previous: { start: '2026-02-28', end: '2026-03-06' },
    asOf: '2026-03-14',
    empty: false,
    achievements: {
      habits: [{ habitId: H1, completed: 7, missed: 0, rate: 1 }],
      goalsCompleted: [],
      milestones: [{ goalId: G1, count: 2 }],
      tasksCompleted: 3,
      taskIds: [T1],
      focusSeconds: 3000,
      focusSessions: 2,
      streaks: [{ habitId: H1, unit: 'day', length: 9 }],
    },
    consistency: {
      completed: 8,
      missed: 6,
      skipped: 0,
      completionRate: 0.5714,
      consistency: 0.5714,
      previousCompletionRate: 0.75,
      previousConsistency: 0.75,
      change: -0.1786,
      weekdays: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        completed: 1,
        missed: weekday === 2 ? 1 : 0,
        rate: weekday === 2 ? 0.5 : 1,
      })),
    },
    challenges: {
      habits: [{ habitId: H2, completed: 1, missed: 6, rate: 0.1429 }],
      overdueTasks: 2,
      overdueTaskIds: [T1],
      offTrackGoals: [
        { goalId: G1, progress: 0.05, status: 'off_track', targetDate: '2026-03-30' },
      ],
      weakWeekday: null,
    },
    goals: [{ goalId: G1, progress: 0.05, status: 'off_track', targetDate: '2026-03-30' }],
    nextActions: [
      { type: 'review_habit', source: 'insight', habitId: H2, goalId: null, weekday: null },
      { type: 'finish_overdue_tasks', source: 'rule', habitId: null, goalId: null, weekday: null },
      { type: 'review_goal', source: 'rule', habitId: null, goalId: G1, weekday: null },
    ],
    ...over,
  };
}

function review(over: Partial<GeneratedReview> = {}): GeneratedReview {
  return {
    id: '00000000-0000-4000-8000-0000000000d1',
    kind: 'weekly',
    status: 'generated',
    periodStart: '2026-03-07',
    periodEnd: '2026-03-13',
    timeZone: 'Asia/Tehran',
    weekStart: 'saturday',
    calendar: 'solar_hijri',
    rulesVersion: 1,
    generatedAt: '2026-03-13T21:40:00.000Z',
    payload: payload(),
    names: {
      habits: [
        { id: H1, name: 'Read' },
        { id: H2, name: null },
      ],
      goals: [{ id: G1, name: 'Run a marathon' }],
      tasks: [{ id: T1, name: 'Report' }],
    },
    ...over,
  };
}

let items: Record<string, GeneratedReview[]>;
beforeEach(() => {
  http.get.mockReset();
  items = { weekly: [review()], monthly: [] };
  http.get.mockImplementation(async (path: string, opts: { query: { kind: string } }) => {
    if (path === '/reviews/generated') return { items: items[opts.query.kind] ?? [] };
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(cleanup);

function renderIt(locale: Locale = 'en', calendar: 'gregorian' | 'solar_hijri' = 'gregorian') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <GeneratedReviews calendar={calendar} />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('GeneratedReviews', () => {
  it('shows the five sections with statements, links, deleted names and evidence', async () => {
    renderIt();
    const article = await screen.findByRole('article');
    expect(article.getAttribute('data-generated-status')).toBe('generated');
    const sections = within(article).getAllByRole('heading', { level: 3 });
    expect(sections.map((h) => h.textContent)).toEqual([
      'Achievements',
      'Consistency',
      'Challenges',
      'Goal progress',
      'Next actions',
    ]);
    expect(within(article).getAllByRole('link', { name: 'Read' })[0]!.getAttribute('href')).toBe(
      `/en/habits/${H1}`,
    );
    expect(article.textContent).toContain('done on 100% of judged days (7 of 7)');
    expect(article.textContent).toContain('is on a streak of 9 days');
    expect(article.textContent).toContain('reached 2 milestones');
    expect(article.textContent).toContain('3 tasks completed');
    expect(article.textContent).toContain('50 minutes of focus in 2 sessions');
    expect(article.textContent).toContain('Habit completion: 57%');
    expect(article.textContent).toContain('Down 18 percentage points from the previous period');
    expect(article.textContent).toContain('Deleted habit');
    expect(article.textContent).toContain('2 tasks were overdue when the period ended');
    expect(article.textContent).toContain('5% done · behind pace');
    // Next actions, in order, with their source.
    const next = article.querySelector('[data-generated-section="next"] ol')!;
    expect([...next.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Look at the schedule of Deleted habit From an insight',
      'Close or reschedule the overdue tasks Open tasks From the review rules',
      'Pick the next step for Run a marathon From the review rules',
    ]);
    // An evidence table per section, with the weekday table under consistency.
    expect(article.querySelectorAll('[data-generated-evidence]')).toHaveLength(5);
    const weekdays = article.querySelector('[data-generated-weekdays]')!;
    expect(within(weekdays as HTMLElement).getAllByRole('row')).toHaveLength(8);
    expect(weekdays.textContent).toContain('Tuesday');
  });

  it('switches to monthly and says when there is no review yet', async () => {
    renderIt();
    await screen.findByRole('article');
    await userEvent.click(screen.getByRole('button', { name: 'Monthly reviews' }));
    expect(await screen.findByText(/No monthly review yet/)).toBeTruthy();
    expect(http.get).toHaveBeenLastCalledWith(
      '/reviews/generated',
      expect.objectContaining({
        query: { kind: 'monthly', limit: 12 },
      }),
    );
  });

  it('an empty period says so; earlier periods can be picked', async () => {
    items.weekly = [
      review({
        id: '00000000-0000-4000-8000-0000000000d2',
        status: 'empty',
        periodStart: '2026-03-14',
        periodEnd: '2026-03-20',
        payload: payload({
          empty: true,
          achievements: {
            ...payload().achievements,
            habits: [],
            milestones: [],
            tasksCompleted: 0,
            taskIds: [],
            focusSeconds: 0,
            focusSessions: 0,
            streaks: [],
          },
          consistency: {
            ...payload().consistency,
            completionRate: null,
            change: null,
            consistency: null,
          },
          challenges: {
            habits: [],
            overdueTasks: 0,
            overdueTaskIds: [],
            offTrackGoals: [],
            weakWeekday: null,
          },
          goals: [],
          nextActions: [],
        }),
      }),
      review(),
    ];
    renderIt();
    const article = await screen.findByRole('article');
    expect(article.getAttribute('data-generated-status')).toBe('empty');
    expect(article.textContent).toContain('Nothing was tracked in this period');
    expect(article.textContent).toContain('No habit days were judged in this period.');
    expect(article.textContent).toContain('No next actions for this period.');
    await userEvent.selectOptions(
      screen.getByLabelText('Period'),
      '00000000-0000-4000-8000-0000000000d1',
    );
    expect((await screen.findByRole('article')).getAttribute('data-generated-status')).toBe(
      'generated',
    );
  });

  it('loading, then an error with retry', async () => {
    http.get.mockRejectedValue(new ApiError('INTERNAL_ERROR', 'x', { status: 500 }));
    renderIt();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
  });

  it('fa: Persian digits, Solar Hijri dates, RTL weekday names', async () => {
    renderIt('fa', 'solar_hijri');
    const article = await screen.findByRole('article');
    expect(article.textContent).toContain('۱۰۰٪');
    expect(article.textContent).toContain('اسفند');
    expect(article.textContent).not.toMatch(/[0-9]/);
    expect(article.textContent).toContain('عادت حذف‌شده');
  });
});
