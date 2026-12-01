// @vitest-environment jsdom
import { focusAnalytics, type FocusAnalyticsSegment } from '@habit/habit-engine';
import type { FocusAnalyticsReport, UserPreferences } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { FocusView, parseFocusView } from './focus-view';

// Backlog P5-02 (ADR-0050): the focus analytics view — the range switcher (incl. custom), KPI
// tiles from the server's numbers, the daily chart with its target line, the hour chart, the top
// lists, the table alternatives, the empty state, RTL mirroring and Persian digits.

const nav = vi.hoisted(() => ({ query: 'view=analytics' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/focus',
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

const TASK = '00000000-0000-4000-8000-0000000000a1';
const GOAL = '00000000-0000-4000-8000-0000000000b1';
const at = (iso: string) => Date.parse(iso);
const seg = (
  id: string,
  start: string,
  end: string,
  over: Partial<FocusAnalyticsSegment> = {},
): FocusAnalyticsSegment => ({
  id,
  kind: 'focus',
  status: 'completed',
  startedAt: at(start),
  endedAt: at(end),
  plannedMinutes: 25,
  actualSeconds: 1500,
  taskId: null,
  goalId: null,
  ...over,
});

/** A report computed by the real engine (UTC, 2030-01-02..08, target 60 min). */
function report(segments: FocusAnalyticsSegment[], over: Partial<FocusAnalyticsReport> = {}) {
  const r = focusAnalytics({
    segments,
    from: '2030-01-02',
    to: '2030-01-08',
    timeZone: 'UTC',
    weekStart: 'monday',
    dailyTargetMinutes: 60,
    today: '2030-01-08',
  });
  return {
    ...r,
    range: '7d',
    today: '2030-01-08',
    timeZone: 'UTC',
    topTasks: r.topTasks.map((l) => ({ ...l, title: 'Write essay' })),
    topGoals: r.topGoals.map((l) => ({ ...l, title: null })),
    ...over,
  } satisfies FocusAnalyticsReport;
}

const FULL = report([
  seg('a', '2030-01-02T09:00:00Z', '2030-01-02T09:25:00Z', { taskId: TASK }),
  seg('b', '2030-01-02T10:00:00Z', '2030-01-02T10:50:00Z', {
    plannedMinutes: 50,
    actualSeconds: 3000,
    taskId: TASK,
    goalId: GOAL,
  }),
  seg('c', '2030-01-05T14:00:00Z', '2030-01-05T14:10:00Z', { status: 'abandoned' }),
  seg('d', '2029-12-30T08:00:00Z', '2029-12-30T08:25:00Z'),
]);

let analytics: FocusAnalyticsReport;
let prefs: UserPreferences;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.query = 'view=analytics';
  analytics = FULL;
  prefs = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path.startsWith('/focus/analytics?')) return analytics;
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(cleanup);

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
          <FocusView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const kpi = (name: string) => document.querySelector(`[data-kpi="${name}"]`)!;
const bars = (chart: string) => [
  ...document.querySelectorAll(
    `[data-analytics-chart="${chart}"] [data-bar], [data-analytics-chart="${chart}"] [data-hour]`,
  ),
];

describe('focus analytics view', () => {
  it('parses the view from the URL', () => {
    expect(parseFocusView('analytics')).toBe('analytics');
    expect(parseFocusView(null)).toBe('timer');
    expect(parseFocusView('nope')).toBe('timer');
  });

  it('shows the server numbers in tiles, charts, tables and top lists (en)', async () => {
    renderView('en');
    await screen.findByText('Focus time');
    const current = document.querySelector('[data-focus-view="analytics"]')!;
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(http.get).toHaveBeenCalledWith('/focus/analytics?range=7d', expect.anything());
    expect(kpi('focus').getAttribute('data-value')).toBe('4500');
    expect(kpi('focus').textContent).toContain('1 h 15 min');
    expect(kpi('blocks').textContent).toContain('2');
    expect(kpi('blocks').textContent).toContain('1 abandoned');
    expect(kpi('average').textContent).toContain('38 min');
    expect(kpi('completion').textContent).toContain('67%');
    expect(kpi('planned').textContent).toContain('75 min');
    expect(kpi('planned').textContent).toContain('of 100 min planned');
    expect(kpi('target').textContent).toContain('1 of 7');
    expect(kpi('trend').textContent).toContain('+200%');
    expect(kpi('best').textContent).toContain('Jan 2');
    // Seven day bars in reading order, the target line, and the table alternative.
    const days = bars('daily');
    expect(days.map((b) => b.getAttribute('data-bar'))).toEqual(FULL.days.map((d) => d.date));
    expect(days[0]!.getAttribute('data-seconds')).toBe('4500');
    expect(document.querySelector('[data-target-line]')).not.toBeNull();
    const rows = document.querySelectorAll('[data-analytics-table="daily"] tbody tr');
    expect(rows).toHaveLength(7);
    expect(rows[0]!.textContent).toContain('1 h 15 min');
    expect(rows[0]!.textContent).toContain('Yes');
    // Hours: 24 bars in order, the table lists hours with focus.
    const hours = bars('hours');
    expect(hours.map((h) => h.getAttribute('data-hour'))[0]).toBe('0');
    expect(hours).toHaveLength(24);
    const hourRows = document.querySelectorAll('[data-analytics-table="hours"] tbody tr');
    expect([...hourRows].map((r) => r.textContent)).toEqual(['09–1025 min', '10–1150 min']);
    expect(document.querySelector('[data-analytics-chart="hours"] desc')!.textContent).toContain(
      '10–11',
    );
    const task = document.querySelector('[data-analytics-top="tasks"] li')!;
    expect(task.textContent).toContain('Write essay');
    expect(task.textContent).toContain('1 h 15 min · 2 blocks');
    expect(document.querySelector('[data-analytics-top="goals"] li')!.textContent).toContain(
      'Deleted item',
    );
  });

  it('switches presets and validates a custom range', async () => {
    const user = userEvent.setup();
    renderView('en');
    await screen.findByText('Focus time');
    await user.click(screen.getByRole('button', { name: '30 days' }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith('/focus/analytics?range=30d', expect.anything()),
    );
    expect(screen.getByRole('button', { name: '30 days' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    const from = document.querySelector<HTMLInputElement>('[data-analytics-from]')!;
    const to = document.querySelector<HTMLInputElement>('[data-analytics-to]')!;
    fireEvent.change(from, { target: { value: '2030-01-10' } });
    fireEvent.change(to, { target: { value: '2030-01-01' } });
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText(/at most 366 days/)).toBeTruthy();
    fireEvent.change(from, { target: { value: '2029-12-01' } });
    await user.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith(
        '/focus/analytics?range=custom&from=2029-12-01&to=2030-01-01',
        expect.anything(),
      ),
    );
  });

  it('charts weeks for ranges longer than 92 days', async () => {
    analytics = { ...FULL, dayCount: 120 };
    renderView('en');
    await screen.findByText('Focus per week');
    expect(bars('daily')).toHaveLength(FULL.weeks.length);
    expect(document.querySelector('[data-target-line]')).toBeNull();
  });

  it('shows an empty state with a way back to the timer', async () => {
    analytics = report([]);
    renderView('en');
    await screen.findByText('No focus in this range yet');
    expect(document.querySelector('[data-analytics-empty] a')!.getAttribute('href')).toBe(
      '/en/focus',
    );
    expect(document.querySelector('[data-kpi]')).toBeNull();
  });

  it('mirrors time in RTL with Persian digits and Solar Hijri dates (fa)', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderView('fa');
    await screen.findByText('زمان تمرکز');
    expect(kpi('focus').textContent).toContain('۱ ساعت و ۱۵ دقیقه');
    expect(kpi('completion').textContent).toMatch(/۶۷/);
    const days = bars('daily');
    expect(days.map((b) => b.getAttribute('data-bar'))).toEqual(
      [...FULL.days].reverse().map((d) => d.date),
    );
    expect(bars('hours')[0]!.getAttribute('data-hour')).toBe('23');
    // 2030-01-02 is 13 Dey 1408 in the Solar Hijri calendar.
    await waitFor(() => expect(kpi('best').textContent).toContain('۱۳ دی'));
    expect(document.body.textContent).not.toMatch(/[0-9]/);
  });
});
