import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The task views in a real browser against the real API (backlog P4-06, ADR-0043), in English
 * (LTR, Gregorian) and Persian (RTL, Solar Hijri): sign up → empty tasks → create two tasks (tags,
 * checklist, due date) → move one on the board by keyboard (arrow mirrored in RTL, columns flowing
 * right to left) → calendar agenda → filter by tag → search → edit the checklist; then the board at
 * 360 px: one column at a time behind tabs, "Move to…" from the card menu, no sideways scrolling
 * and every control at least 44×44 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type TasksMessages = {
  newTask: string;
  statuses: Record<string, string>;
  views: Record<string, string>;
  filter: Record<string, string>;
  actions: Record<string, string>;
  form: Record<string, string>;
  board: Record<string, string>;
};
const tasks = (locale: Locale) => messages(locale).tasks as unknown as TasksMessages;

const MIN_TARGET = 44;
const CONTROLS = 'button, a[href], select, textarea, [role="button"], input';

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/**
 * Every visible control inside `scope` is at least 44×44 CSS px (polled: dialogs animate in). A
 * checkbox counts by its label, which is the hit target.
 */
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

async function createTask(
  page: Page,
  locale: Locale,
  fields: { title: string; due?: string; tag?: string; item?: string; priority?: string },
): Promise<void> {
  const t = tasks(locale);
  await page.locator('[data-new-task]').click();
  const dialog = page.locator('[data-task-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(t.form.title!, { exact: true }).fill(fields.title);
  if (fields.priority) {
    await dialog.getByLabel(t.form.priority!, { exact: true }).selectOption(fields.priority);
  }
  if (fields.due) await dialog.getByLabel(t.form.dueDate!, { exact: true }).fill(fields.due);
  if (fields.tag) {
    await dialog.locator('[data-tag-input]').fill(fields.tag);
    await dialog.locator('[data-tag-add]').click();
    await expect(dialog.locator(`[data-tag-chip="${fields.tag}"]`)).toBeVisible();
  }
  if (fields.item) {
    await dialog.locator('[data-checklist-input]').fill(fields.item);
    await dialog.locator('[data-checklist-add]').click();
    await expect(dialog.locator(`[data-checklist-item="${fields.item}"]`)).toBeVisible();
  }
  await written(page, () => dialog.locator('[data-submit]').click());
  await expect(dialog).toBeHidden();
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: create → board by keyboard → calendar → filter → search → checklist`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = tasks(locale);
    const first = locale === 'en' ? 'Write the quarterly report' : 'نوشتن گزارش فصلی';
    const second = locale === 'en' ? 'Book the dentist' : 'وقت گرفتن از دندان‌پزشک';
    const tag = locale === 'en' ? 'work' : 'کار';
    const item = locale === 'en' ? 'Outline' : 'طرح کلی';

    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await page.goto(`/${locale}/tasks`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.locator('[data-tasks-empty="active"]')).toBeVisible();

    await createTask(page, locale, {
      title: first,
      due: addDays(today, 2),
      tag,
      item,
      priority: 'high',
    });
    await createTask(page, locale, { title: second });
    await expect(page.locator('[data-task-row]')).toHaveCount(2);
    const firstRow = page.locator('[data-task-row]').filter({ hasText: first });
    await expect(firstRow.locator(`[data-task-tag="${tag}"]`)).toBeVisible();
    if (locale === 'fa') await expect(firstRow.locator('[data-task-due]')).toContainText(/[۰-۹]/);

    // Board: the view is in the URL; columns flow in reading order.
    await page.locator('[data-view="board"]').click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/tasks\\?view=board$`));
    const todo = page.locator('[data-board-column="todo"]');
    const doing = page.locator('[data-board-column="in_progress"]');
    const todoBox = (await todo.boundingBox())!;
    const doingBox = (await doing.boundingBox())!;
    if (locale === 'fa') expect(todoBox.x).toBeGreaterThan(doingBox.x);
    else expect(todoBox.x).toBeLessThan(doingBox.x);

    // Keyboard move: pick up, arrow towards the next column (mirrored in RTL), drop.
    const card = page.locator('[data-board-card]').filter({ hasText: first });
    await expect(todo.locator('[data-board-card]').filter({ hasText: first })).toBeVisible();
    const handle = card.locator('[data-board-handle]');
    await handle.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('[data-board-live]')).toContainText(first);
    await page.keyboard.press(locale === 'fa' ? 'ArrowLeft' : 'ArrowRight');
    await expect(page.locator('[data-board-live]')).toContainText(t.statuses.in_progress!);
    await written(page, () => page.keyboard.press('Enter'));
    await expect(doing.locator('[data-board-card]').filter({ hasText: first })).toBeVisible();
    await expect(page.locator('[data-board-live]')).toContainText(first);
    await expect(doing.locator('[data-board-handle]')).toBeFocused();

    // Escape cancels a pick-up.
    const secondHandle = page
      .locator('[data-board-card]')
      .filter({ hasText: second })
      .locator('[data-board-handle]');
    await secondHandle.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press(locale === 'fa' ? 'ArrowLeft' : 'ArrowRight');
    await page.keyboard.press('Escape');
    await expect(todo.locator('[data-board-card]').filter({ hasText: second })).toBeVisible();

    // Reload keeps the view (URL) and the move (server).
    await page.reload();
    await expect(
      page
        .locator('[data-board-column="in_progress"] [data-board-card]')
        .filter({ hasText: first }),
    ).toBeVisible();

    // Calendar: grouped by due date.
    await page.locator('[data-view="calendar"]').click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/tasks\\?view=calendar$`));
    await expect(
      page.locator(`[data-agenda-group="${addDays(today, 2)}"]`).filter({ hasText: first }),
    ).toBeVisible();
    await expect(
      page.locator('[data-agenda-group="none"]').filter({ hasText: second }),
    ).toBeVisible();

    // List + filter by tag.
    await page.locator('[data-view="list"]').click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/tasks$`));
    await page.locator('[data-filter-toggle]').click();
    const tagOption = page.locator('[data-task-filter="tag"] option').filter({ hasText: tag });
    await page
      .locator('[data-task-filter="tag"]')
      .selectOption((await tagOption.getAttribute('value'))!);
    await expect(page.locator('[data-task-row]')).toHaveCount(1);
    await expect(page.locator('[data-task-row]').first()).toContainText(first);
    await page.locator('[data-task-filter="tag"]').selectOption('');
    await expect(page.locator('[data-task-row]')).toHaveCount(2);

    // Search (debounced `q`).
    await page.locator('[data-task-search]').fill(locale === 'en' ? 'dentist' : 'دندان');
    await expect(page.locator('[data-task-row]')).toHaveCount(1);
    await expect(page.locator('[data-task-row]').first()).toContainText(second);
    await page.locator('[data-task-search]').fill('zzzz-no-match');
    await expect(page.locator('[data-tasks-empty="filtered"]')).toBeVisible();
    await page.locator('[data-filter-clear]').click();
    await expect(page.locator('[data-task-row]')).toHaveCount(2);

    // Edit the checklist: tick, add, then save a field.
    await firstRow.locator('[data-task-open]').click();
    const dialog = page.locator('[data-task-dialog]');
    await expect(dialog).toBeVisible();
    await written(page, () => dialog.getByRole('checkbox', { name: item }).click());
    await expect(dialog.getByRole('checkbox', { name: item })).toBeChecked();
    await dialog.locator('[data-checklist-input]').fill(locale === 'en' ? 'Review' : 'بازبینی');
    await written(page, () => dialog.locator('[data-checklist-add]').click());
    await dialog.getByLabel(t.form.estimatedMinutes!, { exact: true }).fill('90');
    await written(page, () => dialog.locator('[data-submit]').click());
    await expect(dialog).toBeHidden();
    await expect(firstRow.locator('[data-task-checklist-count]')).toContainText(
      locale === 'en' ? '1/2' : '۱/۲',
    );
  });

  test(`/${locale}: board at 360 px — tabs, "Move to…", 44 px targets`, async ({ page }) => {
    test.setTimeout(90_000);
    const t = tasks(locale);
    const title = locale === 'en' ? 'Renew passport' : 'تمدید گذرنامه';
    await signUpAndSignIn(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/${locale}/tasks?view=board`);
    await expect(page.locator('[data-tasks-empty="active"]')).toBeVisible();
    await page.locator('[data-new-task]').click();
    await expect(page.locator('[data-task-dialog]')).toBeVisible();
    await expectTouchTargets(page, '[data-task-dialog]');
    await expectNoPageOverflow(page);
    await page.locator('[data-task-dialog]').getByLabel(t.form.title!, { exact: true }).fill(title);
    await written(page, () => page.locator('[data-task-dialog] [data-submit]').click());
    await expect(page.locator('[data-task-dialog]')).toBeHidden();

    // One column at a time behind tabs.
    await expect(page.locator('[data-board-tab="todo"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-board-column="todo"]')).toBeVisible();
    await expect(page.locator('[data-board-column="completed"]')).toBeHidden();
    await expect(page.locator('[data-board-handle]')).toBeHidden();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-tasks-view]');

    // "Move to…" from the card's menu.
    await page.locator('[data-task-menu]').click();
    await written(page, () => page.locator('[data-move-to="completed"]').click());
    await page.locator('[data-board-tab="completed"]').click();
    await expect(
      page.locator('[data-board-column="completed"] [data-board-card]').filter({ hasText: title }),
    ).toBeVisible();
    await expect(page.locator('[data-board-column="todo"]')).toBeHidden();
    await expectNoPageOverflow(page);
  });
}
