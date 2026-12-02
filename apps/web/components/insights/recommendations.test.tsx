// @vitest-environment jsdom
import type { Recommendation, RecommendationList, RecommendationStatus } from '@habit/shared-types';
import { RECOMMENDATION_STATUSES } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { fixtureInsights } from '@/lib/insights/test-fixtures';
import { tabCount, tabOf, TAB_STATUSES } from '@/lib/recommendations/recommendations';
import { RecommendationsView } from './recommendations-view';

// Backlog P6-04 (ADR-0058): the recommendation lifecycle on the insights page — sync, then the
// Active / Accepted / Archived tabs; Accept, "Not for me" with a reason (focus back to the trigger
// on cancel, to the panel after submit), Dismiss; Start experiment on accepted ones; the
// lifecycle line with the reason; empty states; conflict toast; Persian digits in fa.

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

const INSIGHTS = fixtureInsights().insights;
const AT = '2026-03-18T08:00:00.000Z';

function rec(i: number, status: RecommendationStatus, extra: Partial<Recommendation> = {}) {
  const insight = INSIGHTS[i]!;
  return {
    id: `0190e6d4-0000-7000-8000-00000000010${i}`,
    insightId: insight.id,
    insightKey: insight.key,
    type: insight.type,
    subjectKind: insight.subject.kind,
    subjectId: insight.subject.id,
    status,
    rulesVersion: 1,
    insight,
    feedback: null,
    outcome: null,
    timestamps: {
      detectedAt: AT,
      presentedAt: AT,
      acceptedAt: status === 'accepted' ? AT : null,
      rejectedAt: status === 'rejected' ? AT : null,
      experimentStartedAt: null,
      evaluatedAt: null,
      archivedAt: status === 'archived' ? AT : null,
    },
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  } satisfies Recommendation;
}

let rows: Recommendation[] = [];
function listFor(status: string): RecommendationList {
  const wanted = status.split(',');
  const counts = Object.fromEntries(
    RECOMMENDATION_STATUSES.map((s) => [s, rows.filter((r) => r.status === s).length]),
  ) as RecommendationList['counts'];
  return {
    data: rows.filter((r) => wanted.includes(r.status)),
    page: { nextCursor: null, hasMore: false, limit: 100 },
    counts,
    calendar: 'solar_hijri',
  };
}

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
          <RecommendationsView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const t = messages.en.insights.lifecycle;
const cardOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-recommendation-id="${id}"]`);
const findCard = (id: string) =>
  waitFor(() => {
    const el = cardOf(id);
    if (!el) throw new Error(`no card ${id}`);
    return el;
  });

beforeEach(() => {
  rows = [rec(0, 'presented'), rec(1, 'presented'), rec(2, 'accepted'), rec(3, 'rejected')];
  rows[3] = { ...rows[3]!, feedback: { reason: 'too_hard', note: 'Not this month' } };
  http.get.mockReset();
  http.post.mockReset();
  http.get.mockImplementation((path: string, init: { query: { status: string } }) =>
    Promise.resolve(
      path === '/experiments'
        ? {
            data: [],
            page: { nextCursor: null, hasMore: false, limit: 100 },
            counts: { planned: 0, running: 0, completed: 0, cancelled: 0 },
            today: '2026-03-18',
            calendar: 'solar_hijri',
          }
        : listFor(init.query.status),
    ),
  );
  http.post.mockImplementation((path: string, body?: { to: RecommendationStatus }) => {
    if (path === '/experiments') {
      const id = (body as unknown as { recommendationId: string }).recommendationId;
      rows = rows.map((r) => (r.id === id ? { ...r, status: 'experimenting' } : r));
      return Promise.resolve({ id: 'exp-1' });
    }
    if (path === '/recommendations/sync') {
      return Promise.resolve({
        rulesVersion: 1,
        created: 0,
        presented: 0,
        archived: 0,
        suppressed: 0,
        capped: false,
      });
    }
    const id = path.split('/')[2]!;
    const row = rows.find((r) => r.id === id)!;
    const moved = { ...row, status: body!.to, version: row.version + 1 };
    rows = rows.map((r) => (r.id === id ? moved : r));
    return Promise.resolve(moved);
  });
});
afterEach(() => cleanup());

describe('recommendation tabs', () => {
  it('every state belongs to one tab, except the queue', () => {
    expect(tabOf('detected')).toBeNull();
    expect(RECOMMENDATION_STATUSES.filter((s) => s !== 'detected').map(tabOf)).toEqual([
      'active',
      'accepted',
      'archived',
      'accepted',
      'accepted',
      'archived',
    ]);
    const counts = listFor('presented').counts;
    expect(tabCount(counts, 'active')).toBe(2);
    expect(tabCount(counts, 'archived')).toBe(1);
    expect(TAB_STATUSES.accepted).toEqual(['accepted', 'experimenting', 'evaluated']);
  });
});

describe('recommendations on the insights page', () => {
  it('syncs first, then lists the active ones with their actions and tab counts', async () => {
    renderView('en');
    const card = await findCard(rows[0]!.id);
    expect(http.post).toHaveBeenCalledWith('/recommendations/sync');
    expect(http.get).toHaveBeenCalledWith(
      '/recommendations',
      expect.objectContaining({ query: { status: 'presented', limit: 100 } }),
    );
    for (const name of [t.actions.accept, t.actions.reject, t.actions.dismiss]) {
      expect(within(card).getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.getByRole('tab', { name: /Active/ }).getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[data-recommendations-count="active"]')!.textContent).toBe('2');
    expect(document.querySelector('[data-recommendations-count="accepted"]')!.textContent).toBe(
      '1',
    );
  });

  it('Accept moves it with its version, toasts and focuses the panel', async () => {
    const user = userEvent.setup();
    renderView('en');
    const card = await findCard(rows[0]!.id);
    const id = rows[0]!.id;
    await user.click(within(card).getByRole('button', { name: t.actions.accept }));
    expect(http.post).toHaveBeenCalledWith(`/recommendations/${id}/transition`, {
      to: 'accepted',
      expectedVersion: 1,
    });
    await screen.findByText(t.toasts.accepted);
    await waitFor(() => expect(cardOf(id)).toBeNull());
    expect(document.activeElement?.getAttribute('role')).toBe('tabpanel');
  });

  it('"Not for me" asks for a reason; cancel returns focus, submit sends the feedback', async () => {
    const user = userEvent.setup();
    renderView('en');
    const card = await findCard(rows[1]!.id);
    const trigger = within(card).getByRole('button', { name: t.actions.reject });
    await user.click(trigger);
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t.feedback.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await user.click(trigger);
    dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: t.feedback.submit });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(dialog).getByRole('radio', { name: t.reasons.already_doing }));
    await user.type(within(dialog).getByRole('textbox'), '  I walk anyway ');
    await user.click(submit);
    expect(http.post).toHaveBeenCalledWith(`/recommendations/${rows[1]!.id}/transition`, {
      to: 'rejected',
      feedback: { reason: 'already_doing', note: 'I walk anyway' },
      expectedVersion: 1,
    });
    await screen.findByText(t.toasts.rejected);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('tabpanel'));
  });

  it('the Accepted tab opens the experiment dialog (P6-05); Archived shows the reason', async () => {
    const user = userEvent.setup();
    renderView('en');
    await findCard(rows[0]!.id);
    await user.click(screen.getByRole('tab', { name: /Accepted/ }));
    const accepted = await findCard(rows[2]!.id);
    expect(within(accepted).queryByRole('button', { name: t.actions.accept })).toBeNull();
    await user.click(within(accepted).getByRole('button', { name: t.actions.startExperiment }));
    const te = messages.en.insights.experiments;
    const dialog = await screen.findByRole('dialog');
    const hypothesis = dialog.querySelector<HTMLTextAreaElement>('[data-experiment-hypothesis]')!;
    expect(hypothesis.value).not.toBe('');
    const submit = within(dialog).getByRole('button', { name: te.start.submit });
    expect(submit.hasAttribute('disabled')).toBe(true);
    await user.type(within(dialog).getByLabelText(te.start.changeLabel), 'Check in after lunch');
    await user.click(
      within(dialog).getByLabelText(
        te.start.duration.replace('{days, plural, other {# days}}', '14 days'),
      ),
    );
    await user.click(submit);
    expect(http.post).toHaveBeenLastCalledWith(
      '/experiments',
      expect.objectContaining({
        recommendationId: rows[2]!.id,
        change: 'Check in after lunch',
        startDate: '2026-03-18',
        durationDays: 14,
      }),
    );
    await screen.findByText(te.toasts.started);
    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: new RegExp(te.tab) }).getAttribute('aria-selected'),
      ).toBe('true'),
    );

    await user.click(screen.getByRole('tab', { name: /Archived/ }));
    const archived = await findCard(rows[3]!.id);
    expect(archived.textContent).toContain(`Your reason: ${t.reasons.too_hard}`);
    expect(archived.textContent).toContain('Your note: Not this month');
    expect(archived.querySelector('[data-recommendation-action]')).toBeNull();
  });

  it('arrow keys move between tabs, mirrored in RTL', async () => {
    const user = userEvent.setup();
    renderView('fa');
    await findCard(rows[0]!.id);
    const tabs = screen.getAllByRole('tab');
    tabs[0]!.focus();
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(tabs[3]);
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tabs[2]);
  });

  it('Persian: tab counts in Persian digits, the lifecycle date in the Solar Hijri calendar', async () => {
    const user = userEvent.setup();
    renderView('fa');
    await findCard(rows[0]!.id);
    expect(document.querySelector('[data-recommendations-count="active"]')!.textContent).toBe('۲');
    await user.click(screen.getByRole('tab', { name: /بایگانی/ }));
    const archived = await findCard(rows[3]!.id);
    // 2026-03-18 is 27 Esfand 1404.
    expect(archived.querySelector('[data-recommendation-lifecycle]')!.textContent).toContain(
      '۱۴۰۴',
    );
  });

  it('a refused move shows the conflict toast', async () => {
    const user = userEvent.setup();
    renderView('en');
    const card = await findCard(rows[0]!.id);
    http.post.mockRejectedValueOnce(new ApiError('CONFLICT', 'no', { status: 409 }));
    await user.click(within(card).getByRole('button', { name: t.actions.dismiss }));
    await screen.findByText(t.toasts.conflict);
  });

  it('empty states: no recommendations at all, and an empty tab', async () => {
    const user = userEvent.setup();
    rows = [];
    renderView('en');
    const empty = await waitFor(() => {
      const el = document.querySelector('[data-insights-empty]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(empty.textContent).toContain(messages.en.insights.emptyTitle);
    await user.click(screen.getByRole('tab', { name: /Archived/ }));
    await screen.findByText(t.empty.archivedTitle);
  });
});
