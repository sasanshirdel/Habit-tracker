// @vitest-environment jsdom
import type { Experiment, ExperimentList } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { ExperimentsPanel } from './experiments-view';

// Backlog P6-05 (ADR-0059): the Experiments tab — running (day X of N, provisional value so far,
// cancel with confirmation), awaiting results (evaluate now), completed (outcome, before / during
// comparison and table, no causal claim, conclusion editor), empty state, Persian digits.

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

const AT = '2026-03-18T08:00:00.000Z';
const HABIT = '0190e6d4-0000-7000-8000-000000000201';

function experiment(id: string, extra: Partial<Experiment>): Experiment {
  return {
    id,
    recommendationId: null,
    status: 'running',
    phase: 'running',
    hypothesis: 'Mornings are easier',
    change: 'Walk before breakfast',
    metricId: 'habits.completion_rate',
    subject: { kind: 'habit', id: HABIT, weekday: null, name: 'Walk' },
    successRule: { kind: 'at_least', value: 0.8 },
    baseline: { from: '2026-02-28', to: '2026-03-13' },
    window: { from: '2026-03-14', to: '2026-03-27' },
    durationDays: 14,
    progress: null,
    evaluation: null,
    outcome: null,
    conclusion: null,
    startedAt: AT,
    evaluatedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  };
}

const running = experiment('e-run', {
  progress: {
    day: 5,
    of: 14,
    soFar: {
      range: { from: '2026-03-14', to: '2026-03-18' },
      value: 0.75,
      sampleSize: 4,
      counts: { completed: 3, missed: 1 },
    },
  },
});
const completed = experiment('e-done', {
  status: 'completed',
  phase: 'completed',
  window: { from: '2026-02-14', to: '2026-02-27' },
  baseline: { from: '2026-01-31', to: '2026-02-13' },
  outcome: 'helped',
  evaluatedAt: AT,
  evaluation: {
    baseline: {
      range: { from: '2026-01-31', to: '2026-02-13' },
      value: 0.5,
      sampleSize: 14,
      counts: { completed: 7, missed: 7 },
    },
    result: {
      range: { from: '2026-02-14', to: '2026-02-27' },
      value: 0.857,
      sampleSize: 14,
      counts: { completed: 12, missed: 2 },
    },
    target: 0.8,
    delta: 0.357,
    minSamples: 5,
    outcome: 'helped',
    unclearReason: null,
    rulesVersion: 1,
  },
});
const awaiting = experiment('e-wait', {
  phase: 'awaiting_evaluation',
  metricId: 'focus.time',
  subject: { kind: 'focus', id: null, weekday: null, name: null },
  successRule: { kind: 'at_least', value: 1800 },
});

let rows: Experiment[] = [];
const listOf = (): ExperimentList => ({
  data: rows,
  page: { nextCursor: null, hasMore: false, limit: 100 },
  counts: { planned: 0, running: 1, completed: 1, cancelled: 0 },
  today: '2026-03-18',
  calendar: 'solar_hijri',
});

function renderPanel(locale: Locale = 'en') {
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
          <ExperimentsPanel />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const t = messages.en.insights.experiments;
const card = (id: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-experiment-id="${id}"]`);
    if (!el) throw new Error(`no card ${id}`);
    return el;
  });

beforeEach(() => {
  rows = [running, completed, awaiting];
  http.get.mockReset();
  http.post.mockReset();
  http.patch.mockReset();
  http.get.mockImplementation(() => Promise.resolve(listOf()));
  http.post.mockImplementation((path: string) => {
    const [, , id, action] = path.split('/');
    const row = rows.find((r) => r.id === id)!;
    const next: Experiment =
      action === 'cancel'
        ? { ...row, status: 'cancelled', phase: 'cancelled', version: row.version + 1 }
        : { ...completed, id: row.id, version: row.version + 1 };
    rows = rows.map((r) => (r.id === id ? next : r));
    return Promise.resolve(next);
  });
  http.patch.mockImplementation((_path: string, body: { conclusion: string | null }) => {
    rows = rows.map((r) =>
      r.id === 'e-done' ? { ...r, conclusion: body.conclusion, version: 2 } : r,
    );
    return Promise.resolve(rows[1]);
  });
});
afterEach(() => cleanup());

describe('experiments tab', () => {
  it('a running experiment shows day X of N and the provisional value so far', async () => {
    renderPanel('en');
    const el = await card('e-run');
    expect(el.textContent).toContain('Day 5 of 14');
    expect(el.querySelector('[data-experiment-so-far]')!.textContent).toBe('So far: 75%');
    expect(el.textContent).toContain(t.progress.provisional);
    expect(el.textContent).toContain('Completion: 80% or higher');
    expect(el.textContent).toContain('Expectation: Mornings are easier');
  });

  it('a completed experiment: outcome, comparison, table, no causal claim, conclusion saved', async () => {
    const user = userEvent.setup();
    renderPanel('en');
    const el = await card('e-done');
    expect(el.querySelector('[data-experiment-outcome]')!.textContent).toBe(t.outcome.helped);
    expect(el.textContent).toContain(
      'Completion was 86% during the experiment, compared with 50% before.',
    );
    expect(el.querySelector('[data-experiment-chart]')!.getAttribute('aria-label')).toBe(
      'Before: 50%. During: 86%.',
    );
    const table = el.querySelector('table')!;
    expect(table.querySelector('caption')!.textContent).toBe(t.result.caption);
    expect(table.textContent).toContain('+36%');
    expect(el.textContent).toContain(t.result.disclaimer);
    const save = within(el).getByRole('button', { name: t.conclusion.save });
    expect(save.hasAttribute('disabled')).toBe(true);
    await user.type(within(el).getByLabelText(t.conclusion.label), 'Keep the morning slot');
    await user.click(save);
    expect(http.patch).toHaveBeenCalledWith('/experiments/e-done', {
      conclusion: 'Keep the morning slot',
      expectedVersion: 1,
    });
    await screen.findByText(t.toasts.saved);
  });

  it('a closed window offers the results now; focus minutes in the rule', async () => {
    const user = userEvent.setup();
    renderPanel('en');
    const el = await card('e-wait');
    expect(el.textContent).toContain(t.awaiting);
    expect(el.textContent).toContain('Focus time per day: 30 minutes or more');
    await user.click(within(el).getByRole('button', { name: t.evaluateNow }));
    expect(http.post).toHaveBeenCalledWith('/experiments/e-wait/evaluate', { expectedVersion: 1 });
    await screen.findByText(t.toasts.evaluated);
  });

  it('cancel asks first; "Keep it" changes nothing', async () => {
    const user = userEvent.setup();
    renderPanel('en');
    const el = await card('e-run');
    await user.click(within(el).getByRole('button', { name: t.cancel.action }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.cancel.keep }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(http.post).not.toHaveBeenCalled();
    await user.click(within(el).getByRole('button', { name: t.cancel.action }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: t.cancel.confirm }),
    );
    expect(http.post).toHaveBeenCalledWith('/experiments/e-run/cancel', { expectedVersion: 1 });
    await screen.findByText(t.toasts.cancelled);
  });

  it('empty state', async () => {
    rows = [];
    renderPanel('en');
    await screen.findByText(t.empty.title);
  });

  it('Persian: digits and Solar Hijri dates', async () => {
    renderPanel('fa');
    const el = await card('e-run');
    expect(el.textContent).toContain('روز ۵ از ۱۴');
    // 2026-03-14 is 23 Esfand 1404.
    expect(el.textContent).toContain('۱۴۰۴');
  });
});
