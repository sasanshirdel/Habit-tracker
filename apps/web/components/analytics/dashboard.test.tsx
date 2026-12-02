// @vitest-environment jsdom
import type {
  AnalyticsDefinitionsResponse,
  AnalyticsMetricId,
  AnalyticsMetricsResponse,
  AnalyticsValue,
  UserPreferences,
} from '@habit/shared-types';
import { ANALYTICS_METRIC_IDS } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import { metricsResponse } from '@/lib/analytics/test-fixtures';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { DashboardView } from './dashboard-view';

// Backlog P6-02 (ADR-0056): the performance dashboard — tiles from the registry values, the
// trend with its granularity switch, the heatmap, the weekday comparison, every chart's table
// alternative, the definitions, empty / loading / error states, the custom range, Persian digits
// and Solar Hijri dates in fa.

vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/overview',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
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

const TODAY = '2030-01-09'; // a Wednesday
const WEEK = { start: '2030-01-07', end: '2030-01-13' };
const cell = (completed: number, missed: number) => ({
  completed,
  missed,
  rate: completed + missed ? completed / (completed + missed) : null,
});

const FULL: Partial<Record<AnalyticsMetricId, AnalyticsValue[]>> = {
  'habits.active': [3],
  'habits.completed': [6],
  'habits.missed': [2],
  'habits.skipped': [1],
  'habits.completion_rate': [0.75],
  'habits.consistency': [0.7],
  'habits.current_streak': [{ day: 4, period: 2 }],
  'habits.longest_streak': [{ day: 12, period: null }],
  'habits.weekday_completion': [{ '1': cell(3, 1), '2': cell(2, 1), '3': cell(1, 0) }],
  'habits.heatmap': [{ '2030-01-07': 3, '2030-01-08': 2, '2030-01-09': 1 }],
  'goals.active': [2],
  'goals.completed': [1],
  'goals.progress_average': [0.4],
  'goals.on_track': [1],
  'goals.off_track': [1],
  'tasks.completed': [5],
  'tasks.overdue': [1],
  'tasks.on_time_rate': [0.8],
  'focus.time': [5400],
  'focus.sessions': [3],
};
const EMPTY = Object.fromEntries(ANALYTICS_METRIC_IDS.map((id) => [id, [null]])) as Partial<
  Record<AnalyticsMetricId, AnalyticsValue[]>
>;
for (const id of ['habits.active', 'goals.active', 'tasks.completed', 'focus.time'] as const) {
  EMPTY[id] = [0];
}

const DEFINITIONS: AnalyticsDefinitionsResponse = {
  metrics: ANALYTICS_METRIC_IDS.map((id) => {
    const [family, name] = id.split('.') as [string, string];
    return {
      id,
      family: family as 'habits',
      version: 1,
      unit: 'count',
      granularities: ['week', 'month'],
      labelKey: `analytics.metrics.${family}.${name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}`,
      definition: `Definition of ${id}.`,
    };
  }),
};

let prefs: UserPreferences;
let summary: Partial<Record<AnalyticsMetricId, AnalyticsValue[]>>;
let overrides: Partial<AnalyticsMetricsResponse>;
let failSummary: boolean;

const TREND_WEEKS = Array.from({ length: 12 }, (_, i) => {
  const start = new Date(Date.parse('2030-01-07T00:00:00Z') - (11 - i) * 7 * 86_400_000);
  const s = start.toISOString().slice(0, 10);
  const e = new Date(start.getTime() + 6 * 86_400_000).toISOString().slice(0, 10);
  return { start: s, end: e };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T10:00:00Z`));
  http.get.mockReset();
  prefs = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  summary = FULL;
  overrides = {};
  failSummary = false;
  http.get.mockImplementation(
    async (path: string, options?: { query?: Record<string, string> }) => {
      if (path === '/account/preferences') return prefs;
      if (path === '/analytics/definitions') return DEFINITIONS;
      if (path !== '/analytics/metrics') throw new Error(`unexpected GET ${path}`);
      const q = options!.query!;
      if (q.ids === 'habits.heatmap') {
        return metricsResponse(
          'week',
          [WEEK],
          { 'habits.heatmap': summary['habits.heatmap']! },
          {
            today: TODAY,
            ...overrides,
          },
        );
      }
      if (q.ids?.startsWith('habits.completion_rate')) {
        const periods = q.period === 'day' ? [{ start: TODAY, end: TODAY }] : TREND_WEEKS;
        return metricsResponse(
          q.period as 'week',
          periods,
          {
            'habits.completion_rate': periods.map((_, i) => (i === 0 ? null : i / periods.length)),
            'habits.completed': periods.map((_, i) => i),
            'habits.missed': periods.map(() => 1),
          },
          { today: TODAY, ...overrides },
        );
      }
      if (failSummary) throw new ApiError('INTERNAL_ERROR', 'boom', { status: 500 });
      if (q.period === 'week' && q.from !== q.to) {
        // A custom range: two whole weeks.
        const two = Object.fromEntries(
          Object.entries(summary).map(([k, v]) => [k, [v[0], v[0]]]),
        ) as typeof summary;
        return metricsResponse('week', [{ start: '2029-12-31', end: '2030-01-06' }, WEEK], two, {
          today: TODAY,
          ...overrides,
        });
      }
      return metricsResponse(q.period as 'week', [WEEK], summary, { today: TODAY, ...overrides });
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderView(locale: Locale = 'en') {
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
          <DashboardView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const tile = (metric: string) => document.querySelector(`[data-metric="${metric}"]`)!;
const metricsCalls = () =>
  http.get.mock.calls
    .filter(([path]) => path === '/analytics/metrics')
    .map(([, o]) => (o as { query: Record<string, string> }).query);

describe('performance dashboard', () => {
  it('shows the registry values in tiles for this week (en)', async () => {
    renderView('en');
    await waitFor(() => expect(tile('habits.completion_rate')).not.toBeNull());
    expect(metricsCalls()).toContainEqual({ period: 'week', from: TODAY, to: TODAY });
    expect(tile('habits.completion_rate').textContent).toContain('75%');
    expect(tile('habits.completion_rate').textContent).toContain(
      '6 completed · 2 missed · 1 skipped',
    );
    expect(tile('habits.consistency').textContent).toContain('70%');
    expect(tile('habits.current_streak').textContent).toContain('4 days');
    expect(tile('habits.current_streak').textContent).toContain('2 weeks or months');
    expect(tile('habits.longest_streak').textContent).toContain('12 days');
    expect(tile('habits.active').getAttribute('data-value')).toBe('3');
    expect(tile('goals.progress_average').textContent).toContain('40%');
    expect(tile('goals.off_track').textContent).toContain('1');
    expect(tile('tasks.on_time_rate').textContent).toContain('80%');
    expect(tile('focus.time').textContent).toContain('1 h 30 min');
    expect(tile('focus.sessions').getAttribute('data-value')).toBe('3');
    expect(document.querySelector('[data-dashboard-range]')!.textContent).toBe(
      'Jan 7, 2030 – Jan 13, 2030',
    );
  });

  it('draws the trend, switches its granularity, and has a table alternative', async () => {
    renderView('en');
    const trend = await waitFor(() => {
      const el = document.querySelector('[data-dashboard-chart="trend"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const bars = trend.querySelectorAll('[data-trend-bar]');
    expect(bars).toHaveLength(12);
    expect(bars[0]!.getAttribute('data-rate')).toBe('');
    expect(
      within(trend as HTMLElement)
        .getByRole('img')
        .getAttribute('aria-label'),
    ).toContain('12 periods');
    const rows = trend.querySelectorAll('[data-chart-table="trend"] tbody tr');
    expect(rows).toHaveLength(12);
    expect(rows[0]!.textContent).toContain('—');
    expect(rows[11]!.textContent).toContain('92%');
    await userEvent.click(screen.getByRole('button', { name: 'Day' }));
    await waitFor(() => expect(metricsCalls().some((q) => q.period === 'day')).toBe(true));
    expect(screen.getByRole('button', { name: 'Day' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('heatmap: a cell per date with its count in words, keyboard navigation and a table', async () => {
    renderView('en');
    const grid = await screen.findByRole('grid', { name: 'Habits completed per day' });
    const cells = grid.querySelectorAll('[data-heat-date]');
    expect(cells.length).toBeGreaterThan(0);
    const jan7 = grid.querySelector('[data-heat-date="2030-01-07"]')!;
    expect(jan7.getAttribute('aria-label')).toBe('Monday, January 7, 2030: 3 habits completed');
    const today = grid.querySelector('[data-heat-date="2030-01-09"]') as HTMLElement;
    expect(today.tabIndex).toBe(0);
    today.focus();
    fireEvent.keyDown(today, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('data-heat-date')).toBe('2030-01-08');
    const rows = document.querySelectorAll('[data-chart-table="heatmap"] tbody tr');
    expect(rows).toHaveLength(3);
    expect(
      document.querySelector('[data-dashboard-chart="heatmap"] [data-chart-summary]')!.textContent,
    ).toContain('3 days with a completed habit; at most 3 in one day');
  });

  it('weekday comparison follows the week start, with rates in text and a table', async () => {
    renderView('en');
    const chart = await waitFor(() => {
      const el = document.querySelector('[data-dashboard-chart="weekday"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const items = [...chart.querySelectorAll('[data-weekday]')];
    expect(items.map((i) => i.getAttribute('data-weekday'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
    ]);
    expect(items[0]!.textContent).toBe('Monday75%');
    expect(items[3]!.textContent).toContain('—');
    expect(chart.querySelector('[data-chart-summary]')!.textContent).toBe(
      'Best day Wednesday 100%; weakest day Tuesday 67%.',
    );
    expect(chart.querySelectorAll('[data-chart-table="weekday"] tbody tr')).toHaveLength(7);
  });

  it('explains each section with the registry definitions', async () => {
    renderView('en');
    await screen.findByText('Habits completed per day');
    const goals = document.querySelector('[data-dashboard-section="goals"]')!;
    const details = goals.querySelector('[data-dashboard-definitions]')!;
    expect(details.querySelector('summary')!.textContent).toBe('How is this calculated?');
    await waitFor(() => expect(details.querySelectorAll('[data-definition]')).toHaveLength(5));
    const first = details.querySelector('[data-definition="goals.active"]')!;
    expect(first.querySelector('dt')!.textContent).toBe('Active goals');
    expect(first.querySelector('dd')!.getAttribute('lang')).toBe('en');
    expect(first.querySelector('dd')!.textContent).toBe('Definition of goals.active.');
  });

  it('a new account sees an empty state with a link in every section', async () => {
    summary = EMPTY;
    renderView('en');
    await waitFor(() =>
      expect(document.querySelectorAll('[data-dashboard-empty]')).toHaveLength(4),
    );
    const links = [...document.querySelectorAll('[data-dashboard-empty] a')].map((a) =>
      a.getAttribute('href'),
    );
    expect(links).toEqual(['/en/habits', '/en/goals', '/en/tasks', '/en/focus']);
    expect(screen.getByText('No habits tracked in this period')).toBeTruthy();
    expect(document.querySelector('[data-dashboard-chart]')).toBeNull();
  });

  it('shows a skeleton while loading and an error with retry', async () => {
    failSummary = true;
    renderView('en');
    expect(document.querySelector('[data-dashboard-loading]')).not.toBeNull();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toBe('');
    failSummary = false;
    await userEvent.click(within(alert).getByRole('button'));
    await waitFor(() => expect(tile('habits.completion_rate')).not.toBeNull());
  });

  it('custom range: validates, reads whole weeks and merges them', async () => {
    renderView('en');
    await waitFor(() => expect(tile('habits.completion_rate')).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Custom range' }));
    const from = document.querySelector('[data-dashboard-from]') as HTMLInputElement;
    const to = document.querySelector('[data-dashboard-to]') as HTMLInputElement;
    fireEvent.change(from, { target: { value: '2030-01-09' } });
    fireEvent.change(to, { target: { value: '2030-01-01' } });
    await userEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText(/at most 366 days apart/)).toBeTruthy();
    fireEvent.change(from, { target: { value: '2030-01-01' } });
    fireEvent.change(to, { target: { value: '2030-01-09' } });
    await userEvent.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() =>
      expect(document.querySelector('[data-dashboard-range]')!.textContent).toBe(
        'Whole weeks: Dec 31, 2029 – Jan 13, 2030',
      ),
    );
    expect(metricsCalls()).toContainEqual({ period: 'week', from: '2030-01-01', to: '2030-01-09' });
    expect(tile('habits.completion_rate').textContent).toContain('75%');
    expect(tile('habits.completion_rate').textContent).toContain('12 completed');
    expect(tile('habits.consistency').textContent).toContain('Shown for a single week or month');
    expect(tile('habits.consistency').getAttribute('data-value')).toBe('');
    expect(tile('focus.time').textContent).toContain('3 h 0 min');
  });

  it('fa: Persian digits, Solar Hijri dates, Saturday weeks and Persian weekday names', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    overrides = { calendar: 'solar_hijri', weekStart: 'saturday' };
    renderView('fa');
    await waitFor(() => expect(tile('habits.completion_rate')).not.toBeNull());
    expect(tile('habits.completion_rate').textContent).toContain('۷۵');
    expect(tile('habits.current_streak').textContent).toContain('۴ روز');
    expect(tile('focus.time').textContent).toContain('۱ ساعت و ۳۰ دقیقه');
    // 2030-01-07 is 17 Dey 1408 in the Solar Hijri calendar.
    expect(document.querySelector('[data-dashboard-range]')!.textContent).toContain('دی');
    expect(document.querySelector('[data-dashboard-range]')!.textContent).toContain('۱۴۰۸');
    const weekdays = [...document.querySelectorAll('[data-weekday]')].map((i) =>
      i.getAttribute('data-weekday'),
    );
    expect(weekdays).toEqual(['6', '7', '1', '2', '3', '4', '5']);
    expect(document.querySelector('[data-weekday="6"]')!.textContent).toContain('شنبه');
    const defs = document.querySelector('[data-dashboard-definitions]')!;
    expect(defs.querySelector('summary')!.textContent).toBe('چگونه محاسبه می‌شود؟');
    expect(screen.getByRole('button', { name: 'این هفته' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });
});
