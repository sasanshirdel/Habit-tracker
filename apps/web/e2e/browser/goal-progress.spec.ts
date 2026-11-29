import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Goal milestones and progress in a real browser against the real API (backlog P4-02, ADR-0041),
 * in English (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian digits): create a numeric
 * goal → record progress twice → the summary, chart and table follow → add milestones, tick one
 * off, reorder, edit, delete → correct and void entries (both appended to the history) → archive
 * makes it all read-only; then the goal page at 360 px with milestones and history: no sideways
 * scrolling and every control at least 44×44 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type Messages = {
  form: Record<string, string>;
  progress: {
    form: { errors: Record<string, string> };
    history: Record<string, string>;
  };
  milestones: Record<string, string> & { form: Record<string, string> };
};
const goals = (locale: Locale) => messages(locale).goals as unknown as Messages;

const MIN_TARGET = 44;
const CONTROLS = 'button, a[href], select, textarea, [role="button"], input, summary';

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

/** Runs `action` and waits for the goal-progress write it triggers to succeed. */
async function wrote(page: Page, action: () => Promise<unknown>): Promise<void> {
  const answer = page.waitForResponse(
    (r) =>
      /\/goals\/[0-9a-f-]{36}\/(milestones|progress-entries)/.test(r.url()) &&
      r.request().method() !== 'GET',
  );
  await action();
  expect((await answer).status()).toBeLessThan(300);
}

/** Creates a numeric goal (100 km) in the UI and opens its page. */
async function openNumericGoal(page: Page, locale: Locale, title: string): Promise<void> {
  const t = goals(locale);
  await page.goto(`/${locale}/goals`);
  await page.locator('[data-new-goal]').click();
  const dialog = page.locator('[data-goal-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(t.form.title!, { exact: true }).fill(title);
  await dialog.getByLabel(t.form.type!, { exact: true }).selectOption('numeric');
  await dialog.getByLabel(t.form.targetValue!, { exact: true }).fill('100');
  await dialog.getByLabel(t.form.targetUnit!, { exact: true }).fill('km');
  await dialog.locator('[data-submit]').click();
  await expect(dialog).toBeHidden();
  await page.locator('[data-goal-card]').filter({ hasText: title }).getByRole('link').click();
  await expect(page.locator('[data-goal-progress]')).toBeVisible();
}

async function record(page: Page, amount: string, date?: string): Promise<void> {
  const form = page.locator('[data-progress-form]');
  await form.locator('[data-progress-amount]').fill(amount);
  if (date) await form.locator('[data-progress-date]').fill(date);
  await wrote(page, () => form.locator('[data-progress-submit]').click());
}

async function addMilestone(page: Page, title: string, amount: string): Promise<void> {
  await page.locator('[data-milestone-add]').click();
  const dialog = page.locator('[data-milestone-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-milestone-title]').fill(title);
  await dialog.locator('[data-milestone-amount]').fill(amount);
  await wrote(page, () => dialog.locator('[data-milestone-save]').click());
  await expect(dialog).toBeHidden();
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: record → milestones → correct → void → archive (read-only)`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = goals(locale);
    const percent = page.locator('[data-progress-percent]');

    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await openNumericGoal(page, locale, locale === 'en' ? 'Run 100 km' : 'دویدن ۱۰۰ کیلومتر');
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(percent).toHaveAttribute('data-progress-percent', '0');
    await expect(page.locator('[data-progress-chart="empty"]')).toBeVisible();

    // Record progress: a typo is caught first; Persian digits are accepted.
    await page.locator('[data-progress-form] [data-progress-amount]').fill('abc');
    await page.locator('[data-progress-submit]').click();
    await expect(page.locator('[data-progress-form] [data-slot="field-error"]')).toHaveText(
      t.progress.form.errors.amount!,
    );
    await record(page, locale === 'fa' ? '۱۲٫۵' : '12.5');
    await expect(percent).toHaveAttribute('data-progress-percent', '12');
    await record(page, '7.5', addDays(today, -1));
    await expect(percent).toHaveAttribute('data-progress-percent', '20');
    await expect(page.locator('[data-chart-point]')).toHaveCount(2);
    await expect(page.locator('[data-chart-target]')).toHaveCount(1);
    if (locale === 'fa') {
      await expect(page.locator('[data-progress-text]')).toContainText('۲۰');
      await expect(page.locator('[data-progress-history]')).toContainText(/[۰-۹]{4}/);
    }

    // Milestones: add two, tick one off, reorder, edit, delete.
    await addMilestone(page, locale === 'en' ? 'First 10 km' : '۱۰ کیلومتر اول', '10');
    await addMilestone(page, locale === 'en' ? 'Half way' : 'نیمهٔ راه', '50');
    const items = page.locator('[data-milestone]');
    await expect(items).toHaveCount(2);
    await wrote(page, () => items.nth(0).locator('[data-milestone-toggle]').check());
    await expect(items.nth(0)).toHaveAttribute('data-done', 'true');
    await wrote(page, () => items.nth(1).locator('[data-milestone-up]').click());
    await expect(items.nth(0)).toContainText(locale === 'en' ? 'Half way' : 'نیمهٔ راه');
    await items.nth(0).locator('[data-milestone-edit]').click();
    const dialog = page.locator('[data-milestone-dialog]');
    await dialog.locator('[data-milestone-title]').fill(locale === 'en' ? '50 km' : '۵۰ کیلومتر');
    await wrote(page, () => dialog.locator('[data-milestone-save]').click());
    await expect(items.nth(0)).toContainText(locale === 'en' ? '50 km' : '۵۰ کیلومتر');
    await items.nth(1).locator('[data-milestone-delete]').click();
    await wrote(page, () => page.locator('[data-milestone-delete-confirm]').click());
    await expect(items).toHaveCount(1);

    // Correct the newest entry (7.5 → 10): both stay in the history; only the correction counts.
    const entries = page.locator('[data-entry]');
    await expect(entries).toHaveCount(2);
    await entries.nth(0).locator('[data-entry-action="correction"]').click();
    const fix = page.locator('[data-entry-dialog="correction"]');
    await fix.locator('[data-progress-amount]').fill('10');
    await wrote(page, () => fix.locator('[data-entry-confirm="correction"]').click());
    await expect(entries).toHaveCount(3);
    await expect(percent).toHaveAttribute('data-progress-percent', '22');
    await expect(page.locator('[data-entry-counts="false"]')).toHaveCount(1);

    // Void the correction: the amount stops counting, the void is a fourth entry.
    await entries.nth(0).locator('[data-entry-action="void"]').click();
    await wrote(page, () => page.locator('[data-entry-confirm="void"]').click());
    await expect(entries).toHaveCount(4);
    await expect(page.locator('[data-entry-kind="void"]')).toHaveCount(1);
    await expect(percent).toHaveAttribute('data-progress-percent', '12');

    // Archive: progress and milestones become read-only.
    await page.locator('[data-goal-archive="archive"]').click();
    await expect(page.locator('[data-progress-form]')).toHaveCount(0);
    await expect(page.locator('[data-milestone-add]')).toHaveCount(0);
    await expect(page.locator('[data-entry-action]')).toHaveCount(0);
    await expect(page.locator('[data-milestone-toggle]')).toBeDisabled();
  });

  test(`/${locale}: the goal page with progress fits 360 px with 44 px targets`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await signUpAndSignIn(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    await openNumericGoal(page, locale, locale === 'en' ? 'Save 100 km' : 'هدف ۱۰۰ کیلومتر');
    await record(page, '30');
    await addMilestone(
      page,
      locale === 'en' ? 'A long milestone title that wraps' : 'نقطهٔ عطف با عنوانی بلند که می‌شکند',
      '40',
    );
    await page.locator('[data-progress-chart] summary').click();
    await expect(page.locator('[data-progress-table]')).toBeVisible();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-goal-progress]');
    await page.locator('[data-entry-action="correction"]').click();
    await expect(page.locator('[data-entry-dialog="correction"]')).toBeVisible();
    await expectTouchTargets(page, '[data-entry-dialog="correction"]');
    await expectNoPageOverflow(page);
  });
}
