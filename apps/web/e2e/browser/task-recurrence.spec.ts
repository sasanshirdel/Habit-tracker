import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Recurring tasks in a real browser against the real API (backlog P4-05, ADR-0044), in English
 * (LTR, Gregorian) and Persian (RTL, Solar Hijri): create a weekly repeating task with a reminder
 * → the list marks it as repeating → complete it → the next occurrence appears a week later, still
 * repeating; then the repeat editor on a 360 px phone in Persian: custom weekdays, no sideways
 * scrolling and every control at least 44×44 px. `SCREENS_DIR` (optional) saves screenshots.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type RepeatMessages = { label: string; badge: string };
type TaskMessages = { form: Record<string, string>; repeat: RepeatMessages };
const tasks = (locale: Locale) => messages(locale).tasks as unknown as TaskMessages;

const SCREENS = process.env.SCREENS_DIR;
async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SCREENS) return;
  const path = `${SCREENS}/${name}.png`;
  if (selector) await page.locator(selector).screenshot({ path, animations: 'disabled' });
  else await page.screenshot({ path, animations: 'disabled', fullPage: false });
}

/** Runs `action` and waits for the task write it causes to succeed. */
async function written(page: Page, action: () => Promise<unknown>): Promise<void> {
  const answer = page.waitForResponse(
    (r) => /\/tasks(\/|\?|$)/.test(r.url()) && r.request().method() !== 'GET',
  );
  await action();
  expect((await answer).status()).toBeLessThan(300);
}

async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ scope }) => {
            const root = document.querySelector(scope);
            if (!root) return [`no ${scope}`];
            const out: string[] = [];
            const controls = root.querySelectorAll<HTMLElement>(
              'button, a[href], select, textarea, [role="button"], input',
            );
            for (const control of controls) {
              const el =
                control instanceof HTMLInputElement && control.type === 'checkbox'
                  ? (control.closest('label') ?? control)
                  : control;
              const box = el.getBoundingClientRect();
              if (box.width === 0 && box.height === 0) continue;
              if (box.width < 43.5 || box.height < 43.5) {
                out.push(
                  `${control.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
                );
              }
            }
            return out;
          },
          { scope },
        ),
      { message: 'controls smaller than 44×44 px' },
    )
    .toEqual([]);
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: weekly repeating task → complete → next occurrence appears`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewports.desktop);
    const t = tasks(locale);
    const title = locale === 'en' ? 'Water the plants' : 'آب دادن به گلدان‌ها';
    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await page.goto(`/${locale}/tasks`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);

    await page.locator('[data-new-task]').click();
    const dialog = page.locator('[data-task-dialog]');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(t.form.title!, { exact: true }).fill(title);
    await dialog.getByLabel(t.form.dueDate!, { exact: true }).fill(today);
    await dialog.locator('[data-repeat-preset]').selectOption('weekly');
    const summary = dialog.locator('[data-repeat-summary]');
    await expect(summary).toBeVisible();
    if (locale === 'fa') await expect(summary).toContainText(/[۰-۹]/);
    await dialog.locator('[data-reminder-add]').click();
    await expect(dialog.locator('[data-reminder="0"]')).toBeVisible();
    await dialog.locator('[data-field="recurrence"]').scrollIntoViewIfNeeded();
    await shot(page, `repeat-editor-${locale}`, '[data-task-dialog]');
    await written(page, () => dialog.locator('[data-submit]').click());
    await expect(dialog).toBeHidden();

    const rows = page.locator('[data-task-row]').filter({ hasText: title });
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('[data-task-recurring]')).toContainText(t.repeat.badge);

    // Complete it: the next occurrence (a week later) appears, repeating too.
    // Address the row by id: once the next occurrence arrives, "first row" may be the new one.
    const firstId = (await rows.first().getAttribute('data-task-row'))!;
    const done = page.locator(`[data-task-row="${firstId}"] [data-task-complete]`);
    await written(page, () => done.click());
    await expect(done).toBeChecked();
    const next = page.locator(`[data-task-row]:has([data-task-due="${addDays(today, 7)}"])`);
    await expect(next.filter({ hasText: title })).toHaveCount(1);
    await expect(next.locator('[data-task-recurring]')).toBeVisible();
    await expect(next.locator('[data-task-complete]')).not.toBeChecked();
    await expect(rows).toHaveCount(2);
    await shot(page, `list-recurring-${locale}`, '[data-tasks-view]');

    // Reload: the server kept both, and completing is not repeated.
    await page.reload();
    await expect(page.locator('[data-task-row]').filter({ hasText: title })).toHaveCount(2);
  });
}

test('/fa: repeat editor on a 360 px phone — custom weekdays, 44 px targets', async ({ page }) => {
  test.setTimeout(90_000);
  const t = tasks('fa');
  await signUpAndSignIn(page, 'fa');
  const today = await apiToday(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/fa/tasks');
  await page.locator('[data-new-task]').click();
  const dialog = page.locator('[data-task-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(t.form.title!, { exact: true }).fill('ورزش صبحگاهی');
  await dialog.getByLabel(t.form.dueDate!, { exact: true }).fill(today);
  await dialog.locator('[data-repeat-preset]').selectOption('custom');
  await expect(dialog.locator('[data-repeat-custom]')).toBeVisible();
  const toggles = dialog.locator('[data-repeat-weekday]');
  await expect(toggles).toHaveCount(7);
  // Saturday first: Persian weeks start on Saturday with Solar Hijri months.
  await expect(toggles.first()).toHaveAttribute('data-repeat-weekday', '6');
  const pressed = dialog.locator('[data-repeat-weekday][aria-pressed="true"]');
  await expect(pressed).toHaveCount(1);
  const other = dialog.locator('[data-repeat-weekday][aria-pressed="false"]').first();
  await other.click();
  await expect(pressed).toHaveCount(2);
  await dialog.locator('[data-repeat-end]').selectOption('count');
  await expect(dialog.locator('[data-repeat-summary]')).toContainText('۱۰');
  await dialog.locator('[data-reminder-add]').click();
  await expectTouchTargets(page, '[data-task-dialog]');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await dialog.locator('[data-repeat-custom]').scrollIntoViewIfNeeded();
  await shot(page, 'repeat-editor-phone-fa');
  await written(page, () => dialog.locator('[data-submit]').click());
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-task-recurring]')).toHaveCount(1);
});
