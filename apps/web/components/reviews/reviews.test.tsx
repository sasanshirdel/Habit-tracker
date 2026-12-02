// @vitest-environment jsdom
import type { Review, ReviewMetrics, ReviewPreview, UserPreferences } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { parseReviewKind, ReviewsView } from './reviews-view';

// Backlog P4-09 (ADR-0047): the guided review — metrics in words, the four steps, autosave of a
// draft with expectedVersion, completing (frozen numbers), the conflict state, the history, the
// future-period notice, and Persian digits / Solar Hijri dates in fa.

const nav = vi.hoisted(() => ({ replace: vi.fn(), query: 'kind=daily&date=2030-01-08' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => '/reviews',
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

const DAY = '2030-01-08';
const R1 = '00000000-0000-4000-8000-0000000000c1';

const metrics = (over: Partial<ReviewMetrics> = {}): ReviewMetrics => ({
  metricsVersion: 1,
  period: { kind: 'daily', startDate: DAY, endDate: DAY },
  referenceDate: DAY,
  planned: {
    totalMinutes: 195,
    byKind: { task: 90, focus: 90, break: 15, event: 0 },
    blockCount: 4,
    availableMinutes: 480,
  },
  plannedTasks: {
    planned: 2,
    done: 1,
    notDone: 1,
    completionRate: 50,
    doneMinutes: 60,
    notDoneMinutes: 30,
  },
  completed: { total: 2, planned: 1, unplanned: 1 },
  estimates: { count: 1, estimatedMinutes: 60, actualMinutes: 75, differenceMinutes: 15 },
  overdueOpen: 1,
  conflicts: {
    total: 1,
    byKind: {
      overlap: 1,
      buffer_overlap: 0,
      outside_availability: 0,
      over_capacity: 0,
      past_due: 0,
    },
  },
  days: [{ date: DAY, plannedMinutes: 195, blockCount: 4, completedTasks: 2 }],
  ...over,
});

const review = (over: Partial<Review> = {}): Review => ({
  id: R1,
  kind: 'daily',
  periodStart: DAY,
  periodEnd: DAY,
  status: 'draft',
  completedAt: null,
  answers: { wentWell: null, wentBadly: null, lessons: null, nextFocus: null },
  rating: null,
  metrics: metrics(),
  version: 1,
  createdAt: '2030-01-08T10:00:00.000Z',
  updatedAt: '2030-01-08T10:00:00.000Z',
  ...over,
});

let preview: ReviewPreview;
let prefs: UserPreferences;
let history: Review[];

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.replace.mockReset();
  nav.query = 'kind=daily&date=2030-01-08';
  prefs = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  preview = {
    kind: 'daily',
    periodStart: DAY,
    periodEnd: DAY,
    today: DAY,
    timeZone: 'UTC',
    metrics: metrics(),
    review: null,
  };
  history = [];
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/reviews/preview') return preview;
    if (path === '/reviews') return { items: history, nextBefore: null };
    if (path === '/reviews/generated') return { items: [] };
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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
          <ReviewsView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('reviews screen (P4-09)', () => {
  it('parses the kind from the URL', () => {
    expect(parseReviewKind('weekly')).toBe('weekly');
    expect(parseReviewKind('monthly')).toBe('daily');
    expect(parseReviewKind(null)).toBe('daily');
  });

  it('shows the planned-versus-actual summary in words', async () => {
    renderView();
    expect(await screen.findByText('1 of 2 done (50%)')).toBeTruthy();
    expect(screen.getByText('3 h 15 min planned of 8 h available')).toBeTruthy();
    expect(screen.getByText('Focus: 1 h 30 min')).toBeTruthy();
    expect(screen.getByText('2 tasks completed')).toBeTruthy();
    expect(screen.getByText('1 planned, 1 without a block')).toBeTruthy();
    expect(screen.getByText('Estimated 1 h, took 1 h 15 min (1 task)')).toBeTruthy();
    expect(screen.getByText('15 min longer than estimated')).toBeTruthy();
    expect(screen.getByText('1 open task overdue')).toBeTruthy();
    expect(screen.getByText('Overlap: 1')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Step 1 of 4: Summary' })).toBeTruthy();
    const steps = screen.getByRole('list', { name: 'Review steps' });
    expect(within(steps).getAllByRole('button')).toHaveLength(4);
    expect(within(steps).getByRole('button', { current: 'step' }).textContent).toContain('Summary');
    expect(await screen.findByText(/No reviews yet/)).toBeTruthy();
  });

  it('autosaves answers as a draft, then with expectedVersion, and completes', async () => {
    const user = userEvent.setup();
    http.put
      .mockResolvedValueOnce(review({ answers: { ...review().answers, wentWell: 'Deep work' } }))
      .mockResolvedValueOnce(
        review({
          version: 2,
          rating: 4,
          answers: { ...review().answers, wentWell: 'Deep work' },
        }),
      );
    http.post.mockResolvedValue(
      review({ status: 'completed', completedAt: '2030-01-08T20:00:00.000Z', version: 3 }),
    );
    renderView();
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Step 2 of 4: Reflect' })).toBe(
      document.activeElement,
    );
    await user.type(screen.getByLabelText('What went well?'), 'Deep work');
    await waitFor(() => expect(http.put).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(http.put).toHaveBeenLastCalledWith('/reviews', {
      kind: 'daily',
      date: DAY,
      wentWell: 'Deep work',
      wentBadly: null,
      lessons: null,
      nextFocus: null,
      rating: null,
    });
    expect(await screen.findByText('Draft saved')).toBeTruthy();
    await user.click(screen.getByLabelText('4 out of 5'));
    // Leaving the step saves at once.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(http.put).toHaveBeenCalledTimes(2));
    expect(http.put.mock.calls[1]![1]).toMatchObject({ rating: 4, expectedVersion: 1 });
    expect(screen.getByLabelText('What will you focus on next?')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Deep work')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Complete review' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/reviews/${R1}/complete`, { expectedVersion: 2 }),
    );
    expect(await screen.findByText(/Review completed\. Your answers stay editable/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Complete review' })).toBeNull();
  });

  it('opens a completed review on its last step with frozen numbers, and deletes it', async () => {
    const user = userEvent.setup();
    preview.review = review({
      status: 'completed',
      completedAt: '2030-01-08T20:00:00.000Z',
      version: 3,
      metrics: metrics({
        plannedTasks: { ...metrics().plannedTasks, done: 0, notDone: 2, completionRate: 0 },
      }),
      answers: { ...review().answers, nextFocus: 'Ship it' },
    });
    http.delete.mockResolvedValue(undefined);
    renderView();
    expect(await screen.findByRole('heading', { name: 'Step 4 of 4: Finish' })).toBeTruthy();
    expect(screen.getByText('Ship it')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Summary/ }));
    expect(screen.getByText('0 of 2 done (0%)')).toBeTruthy();
    expect(screen.getByText(/frozen when you completed/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Finish/ }));
    await user.click(screen.getByRole('button', { name: 'Delete review' }));
    await user.click(screen.getByRole('button', { name: 'Yes, delete it' }));
    await waitFor(() =>
      expect(http.delete).toHaveBeenCalledWith(`/reviews/${R1}`, {
        query: { expectedVersion: 3 },
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Step 1 of 4: Summary' })).toBeTruthy();
  });

  it('stops autosaving after a version conflict and says why', async () => {
    const user = userEvent.setup();
    preview.review = review({ version: 5 });
    http.put.mockRejectedValue(new ApiError('VERSION_CONFLICT', 'stale', { status: 409 }));
    renderView();
    await user.click(await screen.findByRole('button', { name: 'Next' }));
    await user.type(screen.getByLabelText('What did you learn?'), 'x');
    expect(await screen.findByText(/changed in another tab/, {}, { timeout: 3000 })).toBeTruthy();
    expect(http.put.mock.calls[0]![1]).toMatchObject({ expectedVersion: 5, lessons: 'x' });
  });

  it('disables answers for a period that has not started', async () => {
    preview.periodStart = '2030-01-09';
    preview.periodEnd = '2030-01-09';
    renderView();
    expect(await screen.findByText(/has not started yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect((screen.getByLabelText('What went well?') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('switches to the week and pages dates through the URL', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'Weekly' }));
    expect(nav.replace).toHaveBeenLastCalledWith('/reviews?kind=weekly&date=2030-01-08', {
      scroll: false,
    });
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    expect(nav.replace).toHaveBeenLastCalledWith('/reviews?kind=daily&date=2030-01-07', {
      scroll: false,
    });
  });

  it('lists past reviews with their status', async () => {
    history = [
      review({
        kind: 'weekly',
        periodStart: '2030-01-07',
        periodEnd: '2030-01-13',
        status: 'completed',
        answers: { ...review().answers, nextFocus: 'Fewer meetings' },
      }),
      review({ id: '00000000-0000-4000-8000-0000000000c2', metrics: null }),
    ];
    renderView();
    const list = await screen.findByRole('region', { name: 'Past reviews' });
    const links = await within(list).findAllByRole('link');
    expect(links[0]!.textContent).toContain('Weekly · Mon, Jan 7 – Sun, Jan 13');
    expect(links[0]!.textContent).toContain('Completed · 50% of planned tasks done');
    expect(links[0]!.textContent).toContain('Focus: Fewer meetings');
    expect(links[0]!.getAttribute('href')).toBe('/en/reviews?kind=weekly&date=2030-01-07');
    expect(links[1]!.textContent).toContain('Draft');
  });

  it('speaks Persian with Persian digits and Solar Hijri dates', async () => {
    preview.kind = 'weekly';
    preview.periodStart = '2030-01-07';
    preview.periodEnd = '2030-01-13';
    preview.metrics = metrics({
      days: Array.from({ length: 7 }, (_, i) => ({
        date: `2030-01-${String(7 + i).padStart(2, '0')}`,
        plannedMinutes: i * 30,
        blockCount: i,
        completedTasks: 0,
      })),
    });
    nav.query = 'kind=weekly&date=2030-01-08';
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderView('fa');
    expect(await screen.findByText('۱ از ۲ انجام شد (۵۰٪)')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'مرحلهٔ ۱ از ۴: خلاصه' })).toBeTruthy();
    // 2030-01-07 is 18 Dey 1408 (a Monday).
    expect(screen.getAllByText(/دوشنبه ۱۸ دی/).length).toBeGreaterThan(0);
    expect(screen.getByRole('table')).toBeTruthy();
  });
});
