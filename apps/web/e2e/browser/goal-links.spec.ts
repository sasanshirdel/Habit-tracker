import type { Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { apiToday, createHabit, habits, signUpAndSignIn } from './habits-helpers';

/**
 * Goal ↔ habit ↔ task links in a real browser against the real API (backlog P4-03, ADR-0042), in
 * English (LTR) and Persian (RTL): create a goal → create a habit that contributes to it from the
 * habit dialog's goal select → the goal page lists it → add a linked task inline and tick it off
 * (the API's count follows) → link a second habit from the picker → unlink it → the habit page
 * shows the goal and leads back to it → archiving the goal removes every link control and the
 * habit page says the goal is archived. Then the goal page with links at 360 px: no sideways
 * scrolling and every control at least 44×44 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type LinkMessages = {
  form: Record<string, string>;
  links: {
    habits: Record<string, string>;
    tasks: Record<string, string>;
  };
};
const goals = (locale: Locale) => messages(locale).goals as unknown as LinkMessages;
const habitGoal = (locale: Locale) =>
  (messages(locale).habits as unknown as { detail: { goal: { states: Record<string, string> } } })
    .detail.goal;

const MIN_TARGET = 44;
const CONTROLS = 'button, a[href], select, textarea, [role="button"], input, summary';

const row = (page: Page, name: string): Locator =>
  page.locator('[data-habit-row]').filter({ hasText: name });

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

/** Runs `action` and waits for the habit/task write it triggers to succeed. */
async function linked(page: Page, action: () => Promise<unknown>): Promise<void> {
  const answer = page.waitForResponse(
    (r) =>
      /\/api\/v1\/(habits|tasks)(\/[0-9a-f-]{36})?$/.test(new URL(r.url()).pathname) &&
      ['PATCH', 'POST'].includes(r.request().method()),
  );
  await action();
  expect((await answer).status()).toBeLessThan(300);
}

/** Creates a goal in the UI and returns to the goals list. */
async function createGoal(page: Page, locale: Locale, title: string): Promise<void> {
  const t = goals(locale);
  await page.goto(`/${locale}/goals`);
  await page.locator('[data-new-goal]').click();
  const dialog = page.locator('[data-goal-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(t.form.title!, { exact: true }).fill(title);
  await dialog.getByLabel(t.form.type!, { exact: true }).selectOption('health');
  await dialog.locator('[data-submit]').click();
  await expect(dialog).toBeHidden();
}

async function openGoal(page: Page, locale: Locale, title: string): Promise<void> {
  await page.goto(`/${locale}/goals`);
  await page.locator('[data-goal-card]').filter({ hasText: title }).getByRole('link').click();
  await expect(page.locator('[data-goal-links]')).toBeVisible();
}

/** A habit through the API (the journey covers the dialog once). */
async function apiHabit(page: Page, name: string, goalId: string | null = null): Promise<void> {
  const status = await page.evaluate(
    async ({ api, name, goalId }) => {
      const csrf = (
        (await (await fetch(`${api}/auth/session`, { credentials: 'include' })).json()) as {
          csrfToken: string;
        }
      ).csrfToken;
      const res = await fetch(`${api}/habits`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ name, type: 'binary', schedule: { kind: 'daily' }, goalId }),
      });
      return res.status;
    },
    { api: E2E_API_BASE_URL, name, goalId },
  );
  expect(status).toBe(201);
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: link a habit and tasks to a goal, both ways; archived goals are read-only`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = goals(locale);
    const h = habits(locale);
    const goalTitle = locale === 'en' ? 'Run a half marathon' : 'دویدن نیمه‌ماراتن';
    const habitName = locale === 'en' ? 'Morning run' : 'دویدن صبح';
    const otherHabit = locale === 'en' ? 'Stretch' : 'کشش';
    const taskTitle = locale === 'en' ? 'Buy running shoes' : 'خرید کفش دویدن';

    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await createGoal(page, locale, goalTitle);
    await apiHabit(page, otherHabit);

    // The habit dialog's goal select links a new habit to the goal.
    await page.goto(`/${locale}/habits`);
    await page.getByRole('button', { name: h.newHabit }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(h.form.goal!, { exact: true }).selectOption({ label: goalTitle });
    await createHabit(page, locale, { name: habitName, startsOn: today }, (n) => row(page, n));

    // The goal page lists it.
    await openGoal(page, locale, goalTitle);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    const habitsList = page.locator('[data-section="linked-habits"]');
    await expect(habitsList.locator('[data-linked-habit]')).toHaveCount(1);
    await expect(habitsList).toContainText(habitName);

    // Add a linked task inline, then tick it off: the count comes from the API.
    const tasks = page.locator('[data-section="linked-tasks"]');
    await expect(tasks).toContainText(t.links.tasks.empty!);
    await tasks.getByLabel(t.links.tasks.newLabel!, { exact: true }).fill(taskTitle);
    await linked(page, () => tasks.locator('[data-new-task]').click());
    const task = tasks.locator('[data-linked-task]');
    await expect(task).toHaveCount(1);
    await expect(page.locator('[data-task-count]')).toContainText(
      locale === 'en' ? '0 of 1' : '۰ از ۱',
    );
    await linked(page, () => task.locator('[data-task-toggle]').check());
    await expect(task).toHaveAttribute('data-done', 'true');
    await expect(page.locator('[data-task-count]')).toContainText(
      locale === 'en' ? '1 of 1' : '۱ از ۱',
    );

    // Link the second habit from the picker, then unlink it.
    await page.locator('[data-link-picker="habit"]').click();
    const picker = page.getByRole('dialog');
    await expect(picker).toContainText(otherHabit);
    await linked(page, () => picker.getByRole('button', { name: otherHabit }).click());
    await expect(picker).toBeHidden();
    await expect(habitsList.locator('[data-linked-habit]')).toHaveCount(2);
    await linked(page, () =>
      habitsList
        .locator('[data-linked-habit]')
        .filter({ hasText: otherHabit })
        .locator('[data-link-remove]')
        .click(),
    );
    await expect(habitsList.locator('[data-linked-habit]')).toHaveCount(1);

    // Both ways: the habit page shows the goal and leads back to it.
    await habitsList.getByRole('link', { name: habitName }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/habits/[0-9a-f-]{36}$`));
    const related = page.locator('[data-related-goal-link]');
    await expect(related).toHaveText(goalTitle);
    await related.click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/goals/[0-9a-f-]{36}$`));
    await expect(page.locator('[data-goal-links]')).toBeVisible();

    // Archived goals keep their links but offer no link controls.
    await page.locator('[data-goal-archive="archive"]').click();
    await expect(page.locator('[data-goal-archive="restore"]')).toBeVisible();
    await expect(page.locator('[data-link-picker]')).toHaveCount(0);
    await expect(page.locator('[data-link-remove]')).toHaveCount(0);
    await expect(page.locator('[data-new-task]')).toHaveCount(0);
    await expect(page.locator('[data-task-toggle]')).toBeDisabled();
    await expect(habitsList.locator('[data-linked-habit]')).toHaveCount(1);
    await habitsList.getByRole('link', { name: habitName }).click();
    await expect(page.locator('[data-related-goal]')).toContainText(
      habitGoal(locale).states.archived!,
    );
  });

  test(`/${locale}: the goal page with links fits 360 px with 44 px targets`, async ({ page }) => {
    test.setTimeout(90_000);
    await signUpAndSignIn(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    const goalTitle = locale === 'en' ? 'A goal with a long title' : 'هدفی با عنوانی نسبتاً بلند';
    await createGoal(page, locale, goalTitle);
    await openGoal(page, locale, goalTitle);
    const goalId = new URL(page.url()).pathname.split('/').pop()!;
    await apiHabit(
      page,
      locale === 'en'
        ? 'A habit whose name is long enough to wrap'
        : 'عادتی با نامی بلند که می‌شکند',
      goalId,
    );
    const tasks = page.locator('[data-section="linked-tasks"]');
    await tasks
      .locator('[data-new-task-title]')
      .fill(locale === 'en' ? 'Plan the training weeks' : 'برنامه‌ریزی هفته‌های تمرین');
    await linked(page, () => tasks.locator('[data-new-task]').click());
    await page.reload();
    await expect(page.locator('[data-linked-habit]')).toHaveCount(1);
    await expect(page.locator('[data-linked-task]')).toHaveCount(1);
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-goal-links]');
    await page.locator('[data-link-picker="task"]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectNoPageOverflow(page);
  });
}
