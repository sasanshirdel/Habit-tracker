import type { Page } from '@playwright/test';
import type { Experiment, RecommendationList } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Improvement experiments on the insights page in a real browser against the real API (backlog
 * P6-05, ADR-0059). English on a desktop: the empty Experiments tab, then accept a
 * recommendation and start an experiment from it in the dialog (hypothesis prefilled, length
 * chosen, rule shown) — it shows as running, day 1; then a seeded experiment whose window has
 * already closed (created through the API with a past start, evaluated at once) shows its
 * results. Persian RTL on a 360 px phone: a running experiment started from a recommendation,
 * Persian digits, 44 px targets, no sideways scroll, cancel with confirmation.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type ExperimentMessages = {
  tab: string;
  empty: Record<string, string>;
  start: Record<string, string>;
  outcome: Record<string, string>;
  cancel: Record<string, string>;
  toasts: Record<string, string>;
  result: Record<string, string>;
};
const texts = (locale: Locale) =>
  (messages(locale) as unknown as { insights: { experiments: ExperimentMessages } }).insights
    .experiments;
const lifecycle = (locale: Locale) =>
  (
    messages(locale) as unknown as {
      insights: { lifecycle: { tabs: Record<string, string>; actions: Record<string, string> } };
    }
  ).insights.lifecycle;

const SHOTS = process.env.EXPERIMENTS_SHOTS;
const MIN_TARGET = 44;

async function api<T>(page: Page, method: 'GET' | 'POST', path: string, body?: unknown) {
  const { status, json } = await page.evaluate(
    async ({ base, method, path, body }) => {
      const headers: Record<string, string> = {};
      if (method !== 'GET') {
        const session = await fetch(`${base}/auth/session`, { credentials: 'include' });
        headers['x-csrf-token'] = ((await session.json()) as { csrfToken: string }).csrfToken;
        headers['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${path}`, {
        method,
        credentials: 'include',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as unknown };
    },
    { base: E2E_API_BASE_URL, method, path, body },
  );
  expect(status, `${method} ${path}`).toBeLessThan(300);
  return json as T;
}

/** A daily habit started `back` days ago, checked off on the days `done` picks. */
async function habit(page: Page, name: string, back: number, done: (daysAgo: number) => boolean) {
  const today = await apiToday(page);
  const { habit } = await api<{ habit: { id: string } }>(page, 'POST', '/habits', {
    name,
    type: 'binary',
    schedule: { kind: 'daily' },
    startsOn: addDays(today, -back),
  });
  for (let ago = back; ago >= 1; ago -= 1) {
    if (!done(ago)) continue;
    await api(page, 'POST', `/habits/${habit.id}/check-ins`, {
      operationId: crypto.randomUUID(),
      localDate: addDays(today, -ago),
      action: 'set',
      value: 1,
    });
  }
  return habit.id;
}

/** Syncs and accepts the first presented recommendation through the API. */
async function acceptOne(page: Page) {
  await api(page, 'POST', '/recommendations/sync');
  const list = await api<RecommendationList>(page, 'GET', '/recommendations?status=presented');
  const rec = list.data[0]!;
  return api<RecommendationList['data'][number]>(
    page,
    'POST',
    `/recommendations/${rec.id}/transition`,
    { to: 'accepted', expectedVersion: rec.version },
  );
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              for (const el of root.querySelectorAll<HTMLElement>(
                'button, a[href], summary, label:has(input[type="radio"])',
              )) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
                if (box.width < min - 0.5 || box.height < min - 0.5) {
                  out.push(
                    `${el.textContent?.trim() || el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
                  );
                }
              }
            }
            return out;
          },
          { min: MIN_TARGET, scope },
        ),
      { message: 'controls smaller than 44×44 px', timeout: 5_000 },
    )
    .toEqual([]);
}

async function shot(page: Page, name: string, options: { fullPage?: boolean } = {}) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: options.fullPage ?? true });
  await hide('');
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(name) });

async function openInsights(page: Page, locale: Locale) {
  await page.goto(`/${locale}/insights`);
  await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
  await expect(page.locator('[data-recommendations]')).toBeVisible({ timeout: 20_000 });
}

test('/en: empty tab, start an experiment from a recommendation, then a completed one with results', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const t = texts('en');
  const tl = lifecycle('en');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'en');

  await openInsights(page, 'en');
  await tab(page, t.tab).click();
  await expect(page.locator('[data-experiments-empty]')).toBeVisible();
  await expect(page.locator('[data-experiments-empty]')).toContainText(t.empty.title!);
  await shot(page, 'empty-en-desktop');

  // A habit done on every one of the last 16 days → a recommendation; accept it.
  await habit(page, 'Morning walk', 16, () => true);
  const rec = await acceptOne(page);
  await page.reload();
  await expect(page.locator('[data-recommendations]')).toBeVisible({ timeout: 20_000 });
  await tab(page, tl.tabs.accepted!).click();
  const card = page.locator(`[data-recommendation-id="${rec.id}"]`);
  await card.getByRole('button', { name: tl.actions.startExperiment }).click();
  const dialog = page.locator('[data-experiment-start][data-state="open"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-experiment-hypothesis]')).not.toHaveValue('');
  await expect(dialog.locator('[data-experiment-start-rule]')).toContainText('80%');
  await dialog.locator('[data-experiment-change]').fill('Walk right after breakfast');
  await dialog.getByRole('radio', { name: '14 days' }).check();
  await expectTouchTargets(page, '[data-experiment-start]');
  await shot(page, 'start-dialog-en-desktop', { fullPage: false });
  await dialog.locator('[data-experiment-submit]').click();

  const running = page.locator('[data-experiment-phase="running"]');
  await expect(running).toHaveCount(1, { timeout: 20_000 });
  await expect(running.locator('[data-experiment-progress]')).toHaveAttribute(
    'data-progress-of',
    '14',
  );
  await expect(running.locator('[data-experiment-progress]')).toHaveAttribute(
    'data-progress-day',
    '1',
  );
  const recs = await api<RecommendationList>(page, 'GET', '/recommendations?status=experimenting');
  expect(recs.data.map((r) => r.id)).toEqual([rec.id]);

  // Seeded: a habit done on 4 of the 7 days before the experiment and on all 7 days of it; the
  // experiment started 7 days ago for 7 days, so its window has closed and it is evaluated now.
  const today = await apiToday(page);
  const habitId = await habit(page, 'Read', 14, (ago) => ago <= 7 || ago % 2 === 0);
  const done = await api<Experiment>(page, 'POST', '/experiments', {
    hypothesis: 'Reading at lunch is easier',
    change: 'Read at lunch instead of at night',
    metricId: 'habits.completion_rate',
    subject: { kind: 'habit', id: habitId },
    startDate: addDays(today, -7),
    durationDays: 7,
    successRule: { kind: 'improve_by', value: 0.2 },
  });
  expect(done).toMatchObject({ status: 'completed', outcome: 'helped' });
  await page.reload();
  await expect(page.locator('[data-recommendations]')).toBeVisible({ timeout: 20_000 });
  await tab(page, t.tab).click();
  const result = page.locator(`[data-experiment-id="${done.id}"]`);
  await expect(result.locator('[data-experiment-outcome="helped"]')).toHaveText(t.outcome.helped!);
  await expect(result.locator('[data-experiment-value="during"]')).toHaveText('100%');
  await expect(result.locator('[data-experiment-value="before"]')).toHaveText('57%');
  await expect(result.locator('table')).toContainText(t.result.caption!);
  await expect(result).toContainText(t.result.disclaimer!);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-experiments]');
  await result.scrollIntoViewIfNeeded();
  // A viewport shot: a full-page one draws the fixed shell mid-page.
  await shot(page, 'completed-en-desktop', { fullPage: false });
});

test('/fa: a running experiment on a 360 px phone in RTL, then cancel with confirmation', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const t = texts('fa');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'fa');
  const habitId = await habit(page, 'پیاده‌روی صبح', 16, () => true);
  const rec = await acceptOne(page);
  const today = await apiToday(page);
  const exp = await api<Experiment>(page, 'POST', '/experiments', {
    recommendationId: rec.id,
    hypothesis: 'صبح‌ها راحت‌تر است',
    change: 'پیاده‌روی پیش از صبحانه',
    metricId: 'habits.completion_rate',
    subject: { kind: 'habit', id: habitId },
    startDate: addDays(today, -2),
    durationDays: 14,
    successRule: { kind: 'at_least', value: 0.8 },
  });
  expect(exp.status).toBe('running');

  await page.setViewportSize({ width: 360, height: 780 });
  await openInsights(page, 'fa');
  await tab(page, t.tab).click();
  const card = page.locator(`[data-experiment-id="${exp.id}"]`);
  await expect(card).toBeVisible({ timeout: 20_000 });
  // Day 3 of 14 in Persian digits; the value so far (2 of 2 judged days) is provisional.
  await expect(card.locator('[data-experiment-progress]')).toContainText('روز ۳ از ۱۴');
  await expect(card.locator('[data-experiment-so-far]')).toContainText('۱۰۰');
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-experiments]');
  await shot(page, 'running-fa-phone-360');

  await card.locator('[data-experiment-action="cancel"]').click();
  const dialog = page.locator('[data-experiment-cancel-dialog][data-state="open"]');
  await expect(dialog).toBeVisible();
  await expectTouchTargets(page, '[data-experiment-cancel-dialog]');
  await dialog.locator('[data-experiment-cancel-confirm]').click();
  await expect(card).toHaveAttribute('data-experiment-phase', 'cancelled');
  const recs = await api<RecommendationList>(page, 'GET', '/recommendations?status=accepted');
  expect(recs.data.map((r) => r.id)).toContain(rec.id);
});
