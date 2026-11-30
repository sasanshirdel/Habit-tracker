import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * "Suggest a schedule" in a real browser against the real API (backlog P4-10, ADR-0048), in
 * English (LTR) and Persian (RTL, Persian digits): opening the suggestions changes nothing (a
 * reload shows no new block), Cancel changes nothing, untick one and apply → exactly the ticked
 * blocks exist and no conflict appears; then the phone at 360 px — no sideways scrolling, 44 px
 * targets, apply.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type SuggestionMessages = { button: string; cancel: string; badge: string };
const suggestions = (locale: Locale) =>
  (messages(locale).planner as unknown as { suggestions: SuggestionMessages }).suggestions;

const SHOTS = process.env.SUGGESTIONS_SHOTS;
const MIN_TARGET = 44;

/** Screenshot with the fixed bottom bar hidden (through the CSSOM: CSP) and no toast showing. */
async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const bar = page.locator('[data-nav="bottom"]');
  const hasBar = (await bar.count()) > 0;
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
  if (selector) await page.locator(selector).screenshot({ path: `${SHOTS}/${name}.png` });
  else await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
}

/** Calls the API as the signed-in user (CSRF token on writes); answers status and JSON body. */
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

const blocksOn = async (page: Page, date: string) =>
  (
    await api<{ blocks: { title: string; kind: string }[] }>(
      page,
      'GET',
      `/planner?from=${date}&to=${date}`,
    )
  ).blocks;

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
                'button, a[href], select, input:not([type="checkbox"])',
              )) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
                if (box.width < min - 0.5 || box.height < min - 0.5) {
                  out.push(`${el.getAttribute('aria-label') ?? el.textContent?.trim()}`);
                }
              }
              // A checkbox's 44 px target is its wrapper.
              for (const el of root.querySelectorAll<HTMLElement>('input[type="checkbox"]')) {
                const box = el.parentElement!.getBoundingClientRect();
                if (box.width < min - 0.5 || box.height < min - 0.5) out.push('checkbox');
              }
            }
            return out;
          },
          { min: MIN_TARGET, scope },
        ),
      { message: 'controls smaller than 44×44 px' },
    )
    .toEqual([]);
}

/** Three open tasks and a 09:00–10:00 event on `date`. */
async function seed(page: Page, locale: Locale, date: string) {
  const en = locale === 'en';
  await api(page, 'POST', '/tasks', {
    title: en ? 'Write the report' : 'نوشتن گزارش',
    priority: 'high',
    dueDate: date,
    estimatedMinutes: 60,
  });
  await api(page, 'POST', '/tasks', {
    title: en ? 'Call the bank' : 'تماس با بانک',
    estimatedMinutes: 30,
  });
  const low = await api<{ id: string }>(page, 'POST', '/tasks', {
    title: en ? 'Tidy the inbox' : 'مرتب کردن صندوق',
    priority: 'low',
    estimatedMinutes: 45,
  });
  await api(page, 'POST', '/planner/blocks', {
    date,
    startMinute: 540,
    endMinute: 600,
    kind: 'event',
    title: en ? 'Team meeting' : 'جلسهٔ تیم',
  });
  return { lowId: low.id };
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: suggestions change nothing until applied; untick one and apply`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = suggestions(locale);
    await signUpAndSignIn(page, locale);
    // Tomorrow: the whole window is still ahead whatever the clock says.
    const date = addDays(await apiToday(page), 1);
    const { lowId } = await seed(page, locale, date);

    await page.goto(`/${locale}/planner?view=day&date=${date}`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(1);

    const openSuggestions = async () => {
      await page.getByRole('button', { name: t.button, exact: true }).click();
      const dialog = page.locator('[data-planner-suggestions]');
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('[data-suggestion-item]')).toHaveCount(3);
      return dialog;
    };

    // Open: a proposal only. Nothing is written — not even after Cancel and a reload.
    let dialog = await openSuggestions();
    await expect(dialog.locator('[data-suggestion-item]').first()).toContainText(t.badge);
    await expect(dialog.locator('[data-suggestion-reasons]').first()).not.toBeEmpty();
    if (locale === 'fa') await expect(dialog).toContainText(/[۰-۹]{2}:[۰-۹]{2}/);
    if (SHOTS) {
      // Tall enough to show the whole dialog, footer included.
      await page.setViewportSize({ width: viewports.desktop.width, height: 1300 });
      await shot(
        page,
        locale === 'en' ? 'panel-en-desktop' : 'panel-fa-rtl',
        '[data-planner-suggestions]',
      );
      await page.setViewportSize(viewports.desktop);
    }
    expect(await blocksOn(page, date)).toHaveLength(1);
    await dialog.getByRole('button', { name: t.cancel, exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(1);
    expect(await blocksOn(page, date)).toHaveLength(1);

    // Untick the low-priority task and apply the other two.
    dialog = await openSuggestions();
    await dialog.locator(`[data-suggestion-item="${lowId}"] [data-suggestion-toggle]`).uncheck();
    await expect(dialog.locator('[data-suggestions-live]')).not.toBeEmpty();
    const applied = page.waitForResponse(
      (r) => r.url().includes('/planner/suggestions/apply') && r.request().method() === 'POST',
    );
    await dialog.locator('[data-suggestions-apply]').click();
    expect((await applied).status()).toBe(201);
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(3);
    await expect(page.locator('[data-planner-conflicts="0"]')).toBeVisible();
    const after = await blocksOn(page, date);
    expect(after).toHaveLength(3);
    expect(after.filter((b) => b.kind === 'task')).toHaveLength(2);
    await page.reload();
    await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(3);
    if (locale === 'en') await shot(page, 'after-apply-en');
  });
}

test('/fa: phone at 360 px — suggestions dialog fits, 44 px targets, apply', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 360, height: 800 });
  const t = suggestions('fa');
  await signUpAndSignIn(page, 'fa');
  const date = addDays(await apiToday(page), 1);
  await seed(page, 'fa', date);
  await page.goto(`/fa/planner?date=${date}`);
  await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(1);
  await page.getByRole('button', { name: t.button, exact: true }).click();
  const dialog = page.locator('[data-planner-suggestions]');
  await expect(dialog.locator('[data-suggestion-item]')).toHaveCount(3);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-planner-suggestions]');
  await shot(page, 'phone-360-fa');
  await dialog.locator('[data-suggestions-apply]').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-planner-board]:visible [data-planner-block]')).toHaveCount(4);
  await expectNoPageOverflow(page);
});
