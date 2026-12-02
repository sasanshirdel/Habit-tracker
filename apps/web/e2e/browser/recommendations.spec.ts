import type { Locator, Page } from '@playwright/test';
import type { RecommendationList } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The recommendation lifecycle on the insights page in a real browser against the real API
 * (backlog P6-04, ADR-0058): habits checked off on every day since they started (16 days ago)
 * each give a high-completion insight; the page syncs them into recommendations. English on a
 * desktop: accept one, set one aside with a reason, dismiss one, reload (nothing comes back),
 * start the experiment on the accepted one, and find the others in Archived. Persian RTL on a
 * 360 px phone: the feedback dialog (44 px targets, no sideways scroll), the reason in Persian
 * after a reload.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

const lifecycle = (locale: Locale) =>
  (
    messages(locale) as unknown as {
      insights: {
        lifecycle: {
          tabs: Record<'active' | 'accepted' | 'archived', string>;
          actions: Record<string, string>;
          reasons: Record<string, string>;
          feedback: Record<string, string>;
          toasts: Record<string, string>;
          empty: Record<string, string>;
          experimentNote: string;
        };
      };
    }
  ).insights.lifecycle;

const SHOTS = process.env.RECOMMENDATIONS_SHOTS;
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

/** Daily habits started 16 days ago and checked off on every day before today. */
async function seed(page: Page, names: string[]): Promise<void> {
  const today = await apiToday(page);
  for (const name of names) {
    const { habit } = await api<{ habit: { id: string } }>(page, 'POST', '/habits', {
      name,
      type: 'binary',
      schedule: { kind: 'daily' },
      startsOn: addDays(today, -16),
    });
    for (let back = 16; back >= 1; back -= 1) {
      await api(page, 'POST', `/habits/${habit.id}/check-ins`, {
        operationId: crypto.randomUUID(),
        localDate: addDays(today, -back),
        action: 'set',
        value: 1,
      });
    }
  }
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Controls under `scope` smaller than 44 × 44 px (polled: dialogs zoom in). */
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

async function shot(
  page: Page,
  name: string,
  options: { waitToasts?: boolean; fullPage?: boolean } = {},
) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  if (options.waitToasts !== false) {
    await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  }
  // Fixed elements (bottom bar, capture button) would be drawn mid-page: hidden through the
  // CSSOM, since the screenshot `style` option injects a <style> the CSP blocks.
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: options.fullPage ?? true });
  await hide('');
}

const cards = (page: Page) => page.locator('[data-recommendation-id]');
const toastWith = (page: Page, text: string) =>
  page.locator('[data-slot="toast"]').filter({ hasText: text }).last();
const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(name) });

async function openActive(page: Page, locale: Locale, count: number): Promise<Locator> {
  await page.goto(`/${locale}/insights`);
  await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
  await expect(cards(page)).toHaveCount(count, { timeout: 20_000 });
  return cards(page);
}

test('/en: accept, set aside with a reason, dismiss — the states survive a reload', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const t = lifecycle('en');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'en');
  await seed(page, ['Morning walk', 'Read 20 pages', 'Stretch']);

  const list = await openActive(page, 'en', 3);
  await expect(list.first().locator('[data-recommendation-action]')).toHaveCount(3);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-recommendations]');
  await shot(page, 'active-en-desktop');

  const [a, b, c] = await Promise.all(
    [0, 1, 2].map((i) => list.nth(i).getAttribute('data-recommendation-id')),
  );
  const byId = (id: string | null | undefined) => page.locator(`[data-recommendation-id="${id}"]`);

  await byId(a).getByRole('button', { name: t.actions.accept }).click();
  await expect(toastWith(page, t.toasts.accepted!)).toBeVisible();
  await expect(byId(a)).toHaveCount(0);
  await expect(page.getByRole('tabpanel')).toBeFocused();

  const reject = byId(b).getByRole('button', { name: t.actions.reject });
  await reject.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: t.feedback.cancel }).click();
  await expect(dialog).toHaveCount(0);
  await expect(reject).toBeFocused();
  await reject.click();
  await dialog.getByRole('radio', { name: t.reasons.already_doing }).check();
  await dialog.getByRole('textbox').fill('I walk with a friend.');
  await dialog.getByRole('button', { name: t.feedback.submit }).click();
  await expect(toastWith(page, t.toasts.rejected!)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(byId(b)).toHaveCount(0);

  await byId(c).getByRole('button', { name: t.actions.dismiss }).click();
  await expect(toastWith(page, t.toasts.archived!)).toBeVisible();
  await expect(page.locator('[data-recommendations-empty="active"]')).toBeVisible();

  // Reload: the sync runs again and brings nothing back (open or in its cooldown).
  await page.reload();
  await expect(page.locator('[data-recommendations-empty="active"]')).toBeVisible({
    timeout: 20_000,
  });
  await tab(page, t.tabs.accepted).click();
  await expect(byId(a)).toBeVisible();
  // P6-05: "Start experiment" opens the experiment dialog, then the Experiments tab.
  await byId(a).getByRole('button', { name: t.actions.startExperiment }).click();
  const start = page.locator('[data-experiment-start][data-state="open"]');
  await expect(start).toBeVisible();
  await start.locator('[data-experiment-change]').fill('Walk right after breakfast');
  await start.locator('[data-experiment-submit]').click();
  await expect(page.locator('[data-experiments]')).toBeVisible();
  await tab(page, t.tabs.accepted).click();
  await expect(byId(a)).toHaveAttribute('data-recommendation-status', 'experimenting');
  await expect(byId(a)).toContainText(t.experimentNote);

  await tab(page, t.tabs.archived).click();
  await expect(byId(b)).toHaveAttribute('data-recommendation-status', 'rejected');
  await expect(byId(b)).toContainText(t.reasons.already_doing!);
  await expect(byId(b)).toContainText('I walk with a friend.');
  await expect(byId(c)).toHaveAttribute('data-recommendation-status', 'archived');
  await expectNoPageOverflow(page);
  await shot(page, 'archived-en-desktop');

  const server = await api<RecommendationList>(
    page,
    'GET',
    '/recommendations?status=presented,accepted,experimenting,rejected,archived',
  );
  expect(Object.fromEntries(server.data.map((r) => [r.id, r.status]))).toEqual({
    [a!]: 'experimenting',
    [b!]: 'rejected',
    [c!]: 'archived',
  });
  expect(server.data.find((r) => r.id === b)!.feedback).toEqual({
    reason: 'already_doing',
    note: 'I walk with a friend.',
  });
});

test('/fa: the feedback dialog on a 360 px phone in RTL; the reason in Persian after a reload', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const t = lifecycle('fa');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'fa');
  await seed(page, ['پیاده‌روی صبح', 'مطالعه']);
  await page.setViewportSize({ width: 360, height: 780 });

  const list = await openActive(page, 'fa', 2);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-recommendations]');
  const [a, b] = await Promise.all(
    [0, 1].map((i) => list.nth(i).getAttribute('data-recommendation-id')),
  );
  const byId = (id: string | null | undefined) => page.locator(`[data-recommendation-id="${id}"]`);
  // Persian digits in the tab counts.
  await expect(page.locator('[data-recommendations-count="active"]')).toHaveText('۲');

  await byId(a).getByRole('button', { name: t.actions.reject }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('[data-recommendation-feedback][data-state="open"]')).toBeVisible();
  await dialog.getByRole('radio', { name: t.reasons.too_hard }).check();
  await expectTouchTargets(page, '[data-recommendation-feedback]');
  await expectNoPageOverflow(page);
  // The dialog is fixed: a viewport shot (a full-page one draws the sticky header mid-page).
  await shot(page, 'feedback-fa-phone-360', { fullPage: false });
  await dialog.getByRole('button', { name: t.feedback.submit }).click();
  await expect(toastWith(page, t.toasts.rejected!)).toBeVisible();
  await expect(byId(a)).toHaveCount(0);

  await byId(b).getByRole('button', { name: t.actions.accept }).click();
  await expect(toastWith(page, t.toasts.accepted!)).toBeVisible();

  await page.reload();
  await expect(page.locator('[data-recommendations-empty="active"]')).toBeVisible({
    timeout: 20_000,
  });
  await tab(page, t.tabs.accepted).click();
  await expect(byId(b)).toHaveAttribute('data-recommendation-status', 'accepted');
  await tab(page, t.tabs.archived).click();
  await expect(byId(a)).toContainText(t.reasons.too_hard!);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-recommendations]');
  await shot(page, 'archived-fa-phone-360');
});
