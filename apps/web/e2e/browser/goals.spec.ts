import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Goals in a real browser against the real API (backlog P4-01, ADR-0039), in English (LTR,
 * Gregorian) and Persian (RTL, Solar Hijri, Persian digits): sign up → empty goals list → create a
 * goal → open it → edit → change its status → archive (read-only) → restore → delete → undelete
 * from "Recently deleted"; then the list, the dialog and the goal page at 360 px: no sideways
 * scrolling and every control at least 44×44 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type GoalsMessages = {
  newGoal: string;
  statuses: Record<string, string>;
  states: Record<string, string>;
  empty: Record<string, string>;
  filter: Record<string, string>;
  actions: Record<string, string>;
  delete: Record<string, string>;
  form: Record<string, string>;
  detail: { archivedNote: string };
};
const goals = (locale: Locale) => messages(locale).goals as unknown as GoalsMessages;

const MIN_TARGET = 44;
const CONTROLS = 'button, a[href], select, textarea, [role="button"], input';

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control inside `scope` is at least 44×44 CSS px (polled: dialogs animate in). */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope, selector }) => {
            const root = document.querySelector(scope);
            if (!root) return [`no ${scope}`];
            const out: string[] = [];
            for (const el of root.querySelectorAll<HTMLElement>(selector)) {
              const box = el.getBoundingClientRect();
              if (box.width === 0 && box.height === 0) continue;
              if (getComputedStyle(el).visibility === 'hidden') continue;
              if (box.width < min - 0.5 || box.height < min - 0.5) {
                const name = el.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName;
                out.push(`${name}: ${Math.round(box.width)}×${Math.round(box.height)}`);
              }
            }
            return out;
          },
          { min: MIN_TARGET, scope, selector: CONTROLS },
        ),
      { message: 'controls smaller than 44×44 px' },
    )
    .toEqual([]);
}

async function patched(page: Page, action: () => Promise<unknown>): Promise<void> {
  const answer = page.waitForResponse(
    (r) =>
      /\/goals\/[0-9a-f-]{36}(\/[a-z]+)?(\?|$)/.test(r.url()) && r.request().method() !== 'GET',
  );
  await action();
  expect((await answer).status()).toBeLessThan(300);
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: create → edit → status → archive → restore → delete → undelete`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewports.desktop);
    const t = goals(locale);
    const title = locale === 'en' ? 'Run a half marathon' : 'دویدن نیمه‌ماراتن';
    const renamed = locale === 'en' ? 'Run a full marathon' : 'دویدن ماراتن کامل';

    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await page.goto(`/${locale}/goals`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.locator('[data-goals-empty="active"]')).toBeVisible();

    // Create.
    await page.locator('[data-new-goal]').click();
    const dialog = page.locator('[data-goal-dialog]');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(t.form.title!, { exact: true }).fill(title);
    await dialog.getByLabel(t.form.type!, { exact: true }).selectOption('health');
    await dialog.getByLabel(t.form.successCriteria!, { exact: true }).fill('21.1 km');
    await dialog.getByLabel(t.form.targetDate!, { exact: true }).fill(addDays(today, 30));
    await dialog.getByLabel(t.form.priority!, { exact: true }).selectOption('high');
    await dialog.locator('[data-submit]').click();
    await expect(dialog).toBeHidden();
    const card = page.locator('[data-goal-card]').filter({ hasText: title });
    await expect(card).toBeVisible();
    await expect(card.locator('[data-goal-priority="high"]')).toBeVisible();

    // Open it.
    await card.getByRole('link', { name: title }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/goals/[0-9a-f-]{36}$`));
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    if (locale === 'fa') {
      // Solar Hijri with Persian digits.
      await expect(page.locator('[data-goal-target-date]')).toContainText(/[۰-۹]{4}/);
    }

    // Edit.
    await page.locator('[data-goal-edit]').click();
    await dialog.getByLabel(t.form.title!, { exact: true }).fill(renamed);
    await patched(page, () => dialog.locator('[data-submit]').click());
    await expect(page.getByRole('heading', { level: 1, name: renamed })).toBeVisible();

    // Change status.
    await patched(page, () =>
      page.locator('[data-goal-status-select]').selectOption('in_progress'),
    );
    await expect(page.locator('[data-goal-detail] [data-goal-status="in_progress"]')).toBeVisible();

    // Archive → read-only; restore.
    await patched(page, () => page.locator('[data-goal-archive="archive"]').click());
    await expect(page.getByText(t.detail.archivedNote)).toBeVisible();
    await expect(page.locator('[data-goal-status-select]')).toBeDisabled();
    await expect(page.locator('[data-goal-edit]')).toBeDisabled();
    await patched(page, () => page.locator('[data-goal-archive="restore"]').click());
    await expect(page.getByText(t.detail.archivedNote)).toBeHidden();
    await expect(page.locator('[data-goal-status-select]')).toBeEnabled();

    // Delete (confirmed) → back on the list; undelete from "Recently deleted".
    await page.locator('[data-goal-delete]').click();
    await patched(page, () => page.locator('[data-goal-delete-confirm]').click());
    await expect(page).toHaveURL(`/${locale}/goals`);
    await expect(page.locator('[data-goals-empty="active"]')).toBeVisible();
    await page.locator('[data-goal-filter="state"]').selectOption('deleted');
    const deleted = page.locator('[data-goal-card]').filter({ hasText: renamed });
    await expect(deleted).toBeVisible();
    await patched(page, () => deleted.locator('[data-goal-undelete]').click());
    await page.locator('[data-goal-filter="state"]').selectOption('active');
    await expect(page.locator('[data-goal-card]').filter({ hasText: renamed })).toBeVisible();
  });

  test(`/${locale}: list, dialog and goal page fit 360 px with 44 px targets`, async ({ page }) => {
    test.setTimeout(60_000);
    const t = goals(locale);
    await signUpAndSignIn(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/${locale}/goals`);
    await expect(page.locator('[data-goals-empty="active"]')).toBeVisible();
    await page.locator('[data-new-goal]').click();
    const dialog = page.locator('[data-goal-dialog]');
    await expect(dialog).toBeVisible();
    await expectTouchTargets(page, '[data-goal-dialog]');
    await expectNoPageOverflow(page);
    await dialog
      .getByLabel(t.form.title!, { exact: true })
      .fill(locale === 'en' ? 'Read twelve books this year' : 'خواندن دوازده کتاب امسال');
    await dialog.getByLabel(t.form.type!, { exact: true }).selectOption('learning');
    await dialog.locator('[data-submit]').click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-goal-card]')).toHaveCount(1);
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-goals-view]');
    await page.locator('[data-goal-card] a').click();
    await expect(page.locator('[data-goal-detail]')).toBeVisible();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-goal-detail]');
  });
}
