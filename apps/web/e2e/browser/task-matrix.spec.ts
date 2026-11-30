import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * The Eisenhower matrix in a real browser against the real API (backlog P4-08, ADR-0046), in
 * English (LTR) and Persian (RTL): classify a task with the dialog's toggles, classify another
 * from the unclassified tray by keyboard (Space, arrow, Enter; focus returns to the card), move one
 * with the card's "Move to" menu, reload and find every task where it was put; then the phone at
 * 360 px — one quadrant at a time behind tabs, "Move to" from the menu, no sideways scrolling and
 * every control at least 44×44 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type TasksMessages = {
  form: Record<string, string>;
  quadrants: Record<string, string>;
};
const tasks = (locale: Locale) => messages(locale).tasks as unknown as TasksMessages;

const SHOTS = process.env.EISENHOWER_SHOTS;
const MIN_TARGET = 44;
const CONTROLS = 'button, a[href], select, textarea, [role="button"], input';

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control in `scope` is ≥ 44×44 px (polled: dialogs animate in; checkboxes by label). */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope, selector }) => {
            const root = document.querySelector(scope);
            if (!root) return [`no ${scope}`];
            const out: string[] = [];
            for (const control of root.querySelectorAll<HTMLElement>(selector)) {
              const el =
                control instanceof HTMLInputElement && control.type === 'checkbox'
                  ? (control.closest('label') ?? control)
                  : control;
              const box = el.getBoundingClientRect();
              if (box.width === 0 && box.height === 0) continue;
              if (getComputedStyle(el).visibility === 'hidden') continue;
              if (box.width < min - 0.5 || box.height < min - 0.5) {
                const name =
                  control.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName;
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

/** Runs `action` and waits for the task write it causes to succeed. */
async function written(page: Page, action: () => Promise<unknown>): Promise<void> {
  const answer = page.waitForResponse(
    (r) => /\/tasks(\/|\?|$)/.test(r.url()) && r.request().method() !== 'GET',
  );
  await action();
  expect((await answer).status()).toBeLessThan(300);
}

/** Creates a task with the dialog; `flags` ticks "Place on the matrix" and the given toggles. */
async function createTask(
  page: Page,
  locale: Locale,
  title: string,
  flags?: { urgent: boolean; important: boolean },
  shot?: string,
): Promise<void> {
  const f = tasks(locale).form;
  await page.locator('[data-new-task]').click();
  const dialog = page.locator('[data-task-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(f.title!, { exact: true }).fill(title);
  if (flags) {
    await dialog.locator('[data-task-classify]').check();
    if (flags.urgent) await dialog.locator('[data-task-urgent]').check();
    if (flags.important) await dialog.locator('[data-task-important]').check();
    const zone = flags.urgent
      ? flags.important
        ? 'do_first'
        : 'delegate'
      : flags.important
        ? 'schedule'
        : 'eliminate';
    await expect(dialog.locator('[data-task-quadrant]')).toHaveAttribute(
      'data-task-quadrant',
      zone,
    );
    if (SHOTS && shot) {
      await dialog.locator('[data-task-eisenhower]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${SHOTS}/${shot}.png` });
    }
  }
  await written(page, () => dialog.locator('[data-submit]').click());
  await expect(dialog).toBeHidden();
}

const card = (page: Page, zone: string, title: string) =>
  page.locator(`[data-matrix-zone="${zone}"] [data-matrix-card]`).filter({ hasText: title });

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: classify by dialog, keyboard and menu; moves persist`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const q = tasks(locale).quadrants;
    const first = locale === 'en' ? 'Prepare the board meeting' : 'آماده کردن جلسهٔ هیئت‌مدیره';
    const second = locale === 'en' ? 'Answer the newsletter' : 'پاسخ به خبرنامه';

    await signUpAndSignIn(page, locale);
    await page.goto(`/${locale}/tasks?view=matrix`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.locator('[data-tasks-empty="active"]')).toBeVisible();

    // Classify by the dialog's toggles; the other task starts unclassified (the tray).
    await createTask(
      page,
      locale,
      first,
      { urgent: true, important: true },
      locale === 'en' ? 'dialog-toggles-en' : 'dialog-toggles-fa',
    );
    await createTask(page, locale, second);
    await expect(card(page, 'do_first', first)).toBeVisible();
    await expect(card(page, 'unclassified', second)).toBeVisible();

    // Quadrants are named in words; the urgent column comes first in reading order.
    await expect(page.locator('[data-matrix-zone="schedule"] h2')).toContainText(q.schedule!);
    const doBox = (await page.locator('[data-matrix-zone="do_first"]').boundingBox())!;
    const scheduleBox = (await page.locator('[data-matrix-zone="schedule"]').boundingBox())!;
    if (locale === 'fa') expect(doBox.x).toBeGreaterThan(scheduleBox.x);
    else expect(doBox.x).toBeLessThan(scheduleBox.x);

    // Keyboard: pick the tray card up, Up = Delegate, then the arrow towards "Not urgent"
    // (mirrored in RTL) = Eliminate, back again = Delegate, drop. Focus returns to the card.
    const handle = card(page, 'unclassified', second).locator('[data-matrix-handle]');
    await handle.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('[data-matrix-live]')).toContainText(second);
    await page.keyboard.press('ArrowUp');
    await expect(page.locator('[data-matrix-live]')).toContainText(q.delegate!);
    await page.keyboard.press(locale === 'fa' ? 'ArrowLeft' : 'ArrowRight');
    await expect(page.locator('[data-matrix-live]')).toContainText(q.eliminate!);
    await page.keyboard.press(locale === 'fa' ? 'ArrowRight' : 'ArrowLeft');
    await written(page, () => page.keyboard.press('Enter'));
    await expect(card(page, 'delegate', second)).toBeVisible();
    await expect(page.locator('[data-matrix-zone="delegate"] [data-matrix-handle]')).toBeFocused();

    // Escape cancels a pick-up.
    const firstHandle = card(page, 'do_first', first).locator('[data-matrix-handle]');
    await firstHandle.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(card(page, 'do_first', first)).toBeVisible();

    // "Move to" from the card's menu (the touch path).
    await card(page, 'do_first', first).locator('[data-task-menu]').click();
    await written(page, () => page.locator('[data-move-to-zone="schedule"]').click());
    await expect(card(page, 'schedule', first)).toBeVisible();
    await expect(page.locator('[data-matrix-zone="do_first"] [data-matrix-card]')).toHaveCount(0);

    // Reload: the view (URL) and the classification (server) persist.
    await page.reload();
    await expect(card(page, 'schedule', first)).toBeVisible();
    await expect(card(page, 'delegate', second)).toBeVisible();
    if (locale === 'fa') {
      await expect(page.locator('[data-matrix-zone="schedule"] h2')).toContainText(/[۰-۹]/);
    }
    if (SHOTS) {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/matrix-${locale}-desktop.png`, fullPage: true });
    }

    // The dialog shows where the task is; clearing "Place on the matrix" sends it to the tray.
    await card(page, 'schedule', first).locator('[data-task-open]').click();
    const dialog = page.locator('[data-task-dialog]');
    await expect(dialog.locator('[data-task-classify]')).toBeChecked();
    await expect(dialog.locator('[data-task-important]')).toBeChecked();
    await expect(dialog.locator('[data-task-urgent]')).not.toBeChecked();
    await dialog.locator('[data-task-classify]').uncheck();
    await written(page, () => dialog.locator('[data-submit]').click());
    await expect(dialog).toBeHidden();
    await expect(card(page, 'unclassified', first)).toBeVisible();
  });

  test(`/${locale}: matrix at 360 px — tabs, "Move to", 44 px targets`, async ({ page }) => {
    test.setTimeout(90_000);
    const q = tasks(locale).quadrants;
    const title = locale === 'en' ? 'Renew passport' : 'تمدید گذرنامه';
    await signUpAndSignIn(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/${locale}/tasks?view=matrix`);
    await expect(page.locator('[data-tasks-empty="active"]')).toBeVisible();
    await expectNoPageOverflow(page);
    await page.locator('[data-new-task]').click();
    const dialog = page.locator('[data-task-dialog]');
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-task-classify]').check();
    await expectTouchTargets(page, '[data-task-dialog]');
    await expectNoPageOverflow(page);
    await dialog.getByLabel(tasks(locale).form.title!, { exact: true }).fill(title);
    await dialog.locator('[data-task-urgent]').check();
    await dialog.locator('[data-task-important]').check();
    await written(page, () => dialog.locator('[data-submit]').click());
    await expect(dialog).toBeHidden();

    // One zone at a time behind tabs; no drag handles on phones.
    await expect(page.locator('[data-matrix-tab="do_first"]')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(card(page, 'do_first', title)).toBeVisible();
    await expect(page.locator('[data-matrix-zone="eliminate"]')).toBeHidden();
    await expect(page.locator('[data-matrix-handle]')).toBeHidden();
    await expect(page.locator('[data-matrix-tab="eliminate"]')).toContainText(q.eliminate!);
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-tasks-view]');
    if (SHOTS) {
      // Let the "created" toast close, then capture only the matrix so neither the toast nor the
      // fixed bottom bar covers the tab strip.
      await page.mouse.move(0, 0);
      await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
      const matrix = page.locator('[data-task-matrix]');
      await matrix.scrollIntoViewIfNeeded();
      // Hide the bar through the CSSOM (the screenshot `style` option injects a <style> the CSP blocks).
      const bar = page.locator('[data-nav="bottom"]');
      await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
      await matrix.screenshot({ path: `${SHOTS}/phone-360-${locale}.png` });
      await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
    }

    // "Move to" from the card's menu, then its tab shows it there.
    await card(page, 'do_first', title).locator('[data-task-menu]').click();
    await written(page, () => page.locator('[data-move-to-zone="eliminate"]').click());
    await page.locator('[data-matrix-tab="eliminate"]').click();
    await expect(card(page, 'eliminate', title)).toBeVisible();
    await expect(page.locator('[data-matrix-zone="do_first"]')).toBeHidden();
    await expectNoPageOverflow(page);
  });
}
