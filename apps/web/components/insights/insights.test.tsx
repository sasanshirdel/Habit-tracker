// @vitest-environment jsdom
import type { InsightsResponse } from '@habit/shared-types';
import { INSIGHT_TYPES } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { evidenceRows } from '@/lib/insights/insights';
import { fixtureInsights } from '@/lib/insights/test-fixtures';
import { InsightsView } from './insights-view';

// Backlog P6-03 (ADR-0057): the insights page — cards from real detector output, the confidence
// badge in words, "Why am I seeing this?" with the numbers and Solar Hijri ranges, the action
// link, the success measure, and the empty / loading / error states; Persian digits in fa.

vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/insights',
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

const DATA = fixtureInsights();
const EMPTY: InsightsResponse = { ...DATA, insights: [] };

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
          <InsightsView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const card = (type: string) =>
  document.querySelector<HTMLElement>(`[data-insight="${type}"]`) as HTMLElement;

beforeEach(() => {
  http.get.mockReset();
});
afterEach(() => cleanup());

describe('insights page', () => {
  it('the fixture covers every detector but the rising trend', () => {
    const types = new Set(DATA.insights.map((i) => i.type));
    expect([...types].sort()).toEqual(
      INSIGHT_TYPES.filter((t) => t !== 'completion_trend_up').sort(),
    );
  });

  it('shows one card per insight with description, badge, action and success measure (en)', async () => {
    http.get.mockResolvedValue(DATA);
    renderView('en');
    await waitFor(() => expect(document.querySelector('[data-insights]')).not.toBeNull());
    expect(http.get).toHaveBeenCalledWith('/insights', expect.anything());
    expect(document.querySelectorAll('[data-insight]')).toHaveLength(DATA.insights.length);
    expect(screen.getByRole('status').textContent).toBe(`${DATA.insights.length} insights`);

    const weekday = card('missed_weekday');
    expect(within(weekday).getByRole('heading', { level: 2 }).textContent).toBe('Read 20 pages');
    expect(weekday.querySelector('[data-insight-description]')!.textContent).toBe(
      'Completed on 0 of 12 scheduled Mondays (0%), compared with 100% on the other scheduled days, over the last 12 weeks.',
    );
    expect(weekday.querySelector('[data-insight-confidence]')!.textContent).toBe('High confidence');
    expect(weekday.querySelector('[data-insight-success]')!.textContent).toBe(
      'Completion on Mondays reaches 50% or higher over the next 4 weeks.',
    );
    const link = weekday.querySelector('[data-insight-action]')!;
    expect(link.getAttribute('href')).toBe('/en/habits/0190e6d4-0000-7000-8000-000000000002');
    expect(link.textContent).toBe('Open the habit');

    const overload = card('task_overload');
    expect(within(overload).getByRole('heading', { level: 2 }).textContent).toBe('Tasks');
    expect(overload.querySelector('[data-insight-description]')!.textContent).toBe(
      '3 open tasks are overdue and 2 are due within the next 7 days; over the last 6 weeks, 1 tasks were completed per week on average.',
    );
    expect(overload.querySelector('[data-insight-confidence]')!.textContent).toBe(
      'Medium confidence',
    );
    expect(overload.querySelector('[data-insight-action]')!.getAttribute('href')).toBe('/en/tasks');

    const trend = card('completion_trend_down');
    expect(within(trend).getByRole('heading', { level: 2 }).textContent).toBe('All habits');
    expect(trend.querySelector('[data-insight-action]')!.getAttribute('href')).toBe('/en/overview');
  });

  it('"Why am I seeing this?" shows the range, metric, sample and the numbers table', async () => {
    http.get.mockResolvedValue(DATA);
    renderView('en');
    await waitFor(() => expect(card('missed_weekday')).not.toBeNull());
    const weekday = card('missed_weekday');
    const details = weekday.querySelector('details')!;
    expect(details.open).toBe(false);
    await userEvent.click(within(weekday).getByText('Why am I seeing this?'));
    expect(details.open).toBe(true);
    expect(weekday.querySelector('[data-insight-range]')!.textContent).toMatch(/^Range: .+ – .+$/);
    // Same range on both sides: no separate comparison line.
    expect(weekday.querySelector('[data-insight-comparison-range]')).toBeNull();
    expect(within(details).getByText(/^Metric: /)).toBeTruthy();
    expect(within(details).getByText('Data: 12 samples in 12 weeks with data')).toBeTruthy();
    const rows = [...weekday.querySelectorAll('[data-insight-table] tbody tr')].map((r) =>
      [...r.children].map((c) => c.textContent),
    );
    expect(rows).toEqual([
      ['Weekday', 'Mondays', '—'],
      ['Completed', '0', '72'],
      ['Missed', '12', '0'],
      ['Judged', '12', '72'],
      ['Share', '0%', '100%'],
    ]);
    const trend = card('completion_trend_down');
    expect(trend.querySelector('[data-insight-comparison-range]')!.textContent).toMatch(
      /^Compared with: /,
    );
  });

  it('every evidence key of every card has a label (no missing message)', () => {
    const labels = messages.en.insights.evidence.values as Record<string, string>;
    for (const i of DATA.insights)
      for (const k of evidenceRows(i)) expect(labels[k], k).toBeTruthy();
  });

  it('formats Persian digits and Solar Hijri dates in fa', async () => {
    http.get.mockResolvedValue(DATA);
    renderView('fa');
    await waitFor(() => expect(card('missed_weekday')).not.toBeNull());
    const weekday = card('missed_weekday');
    const text = weekday.querySelector('[data-insight-description]')!.textContent!;
    expect(text).toContain('دوشنبه‌ها');
    expect(text).toContain('۱۲');
    expect(text).not.toMatch(/[0-9]/);
    const range = weekday.querySelector('[data-insight-range]')!.textContent!;
    expect(range).toMatch(/۱۴۰۴/); // 2025-12-20 = 29 Azar 1404
    expect(range).not.toMatch(/[0-9]/);
    expect(weekday.querySelector('[data-insight-confidence]')!.textContent).toBe('اطمینان زیاد');
  });

  it('shows the empty state for an account without enough data', async () => {
    http.get.mockResolvedValue(EMPTY);
    renderView('en');
    await waitFor(() => expect(document.querySelector('[data-insights-empty]')).not.toBeNull());
    expect(screen.getByRole('heading', { name: 'Not enough data yet' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to habits' }).getAttribute('href')).toBe(
      '/en/habits',
    );
  });

  it('shows a loading state, then an error with retry', async () => {
    let reject: (e: unknown) => void = () => undefined;
    http.get.mockReturnValueOnce(new Promise((_, r) => (reject = r)));
    renderView('en');
    expect(document.querySelector('[data-insights-loading]')!.getAttribute('aria-busy')).toBe(
      'true',
    );
    expect(screen.getByRole('status').textContent).toBe('Loading insights…');
    reject(new ApiError('INTERNAL_ERROR', 'x', { status: 500, requestId: 'r1' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    http.get.mockResolvedValue(EMPTY);
    await userEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(document.querySelector('[data-insights-empty]')).not.toBeNull());
  });
});
