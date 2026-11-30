import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Guided reviews in a real browser against the real API (backlog P4-09, ADR-0047), in English
 * (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian digits): plan two task blocks and a
 * focus block for today, complete one task, open "Review today" from the planner, read the
 * planned-versus-actual numbers in words, answer the questions (autosaved as a draft), complete
 * the review, reload — it opens completed — and find it in the history; then the phone at 360 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type ReviewMessages = {
  steps: Record<string, string>;
  questions: Record<string, string>;
  save: Record<string, string>;
  history: Record<string, string>;
  rating: Record<string, string>;
  complete: string;
  next: string;
  completedNote: string;
};
const reviews = (locale: Locale) => messages(locale).reviews as unknown as ReviewMessages;
const plannerReview = (locale: Locale) =>
  (messages(locale).planner as unknown as { review: Record<string, string> }).review;

const SHOTS = process.env.REVIEWS_SHOTS;
const MIN_TARGET = 44;

/** Sends a write to the API as the signed-in user (with the CSRF token); answers the JSON body. */
async function apiWrite<T>(
  page: Page,
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
): Promise<T> {
  const { status, json } = await page.evaluate(
    async ({ api, method, path, body }) => {
      const csrf = (
        (await (await fetch(`${api}/auth/session`, { credentials: 'include' })).json()) as {
          csrfToken: string;
        }
      ).csrfToken;
      const res = await fetch(`${api}${path}`, {
        method,
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as unknown };
    },
    { api: E2E_API_BASE_URL, method, path, body },
  );
  expect(status).toBeLessThan(300);
  return json as T;
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control in `scope` is at least 44×44 px. */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              for (const el of root.querySelectorAll<HTMLElement>(
                'button, a[href], select, textarea, input:not(.sr-only), label[for]',
              )) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
                if (el.tagName === 'LABEL' && !el.closest('[data-review-rating]')) continue;
                if (box.width < min - 0.5 || box.height < min - 0.5) {
                  out.push(
                    `${el.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
                  );
                }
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

/** Screenshot of the page (or one element) with the fixed bottom bar hidden and no toast. */
async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const bar = page.locator('[data-nav="bottom"]');
  const hasBar = (await bar.count()) > 0;
  // Through the CSSOM: the screenshot `style` option injects a <style> the CSP blocks.
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
  if (selector) await page.locator(selector).screenshot({ path: `${SHOTS}/${name}.png` });
  else await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
}

/** Two planned tasks (one completed today, 1 h estimated, 1 h 15 min actual) and a focus block. */
async function plannedToday(page: Page, locale: Locale): Promise<string> {
  const today = await apiToday(page);
  const done = await apiWrite<{ id: string; version: number }>(page, 'POST', '/tasks', {
    title: locale === 'en' ? 'Write the report' : 'نوشتن گزارش',
    estimatedMinutes: 60,
  });
  const open = await apiWrite<{ id: string }>(page, 'POST', '/tasks', {
    title: locale === 'en' ? 'Call the bank' : 'تماس با بانک',
  });
  await apiWrite(page, 'POST', '/planner/blocks', {
    date: today,
    startMinute: 540,
    endMinute: 600,
    taskId: done.id,
  });
  await apiWrite(page, 'POST', '/planner/blocks', {
    date: today,
    startMinute: 600,
    endMinute: 630,
    taskId: open.id,
  });
  await apiWrite(page, 'POST', '/planner/blocks', {
    date: today,
    startMinute: 660,
    endMinute: 750,
    kind: 'focus',
    title: locale === 'en' ? 'Deep work' : 'کار عمیق',
  });
  await apiWrite(page, 'PATCH', `/tasks/${done.id}`, {
    status: 'completed',
    actualMinutes: 75,
    expectedVersion: done.version,
  });
  return today;
}

const reviewSave = (page: Page) =>
  page.waitForResponse(
    (r) => /\/reviews$/.test(new URL(r.url()).pathname) && r.request().method() === 'PUT',
  );

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: review today from the planner — metrics, answers, complete, history`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = reviews(locale);
    await signUpAndSignIn(page, locale);
    const today = await plannedToday(page, locale);

    // Entry point: the planner's day view.
    await page.goto(`/${locale}/planner?view=day&date=${today}`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await page.getByRole('link', { name: plannerReview(locale).today! }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/reviews\\?kind=daily&date=${today}`));

    // 1) Summary: planned vs actual in words.
    const completion = page.locator('[data-review-metric="completion"]');
    await expect(completion).toContainText(
      locale === 'en' ? '1 of 2 done (50%)' : '۱ از ۲ انجام شد (۵۰٪)',
    );
    const estimates = page.locator('[data-review-metric="estimates"]');
    await expect(estimates).toContainText(
      locale === 'en' ? '15 min longer than estimated' : '۱۵ دقیقه بیشتر از تخمین',
    );
    await expect(page.locator('[data-review-metric="planned"]')).toContainText(
      locale === 'en' ? '3 h planned of 8 h available' : '۳ ساعت برنامه‌ریزی‌شده از ۸ ساعت',
    );
    await expect(page.locator('[data-review-overdue="0"]')).toBeVisible();
    await shot(page, locale === 'en' ? 'stepper-metrics-en-desktop' : 'stepper-metrics-fa-rtl');

    // 2) Reflect: typing autosaves a draft.
    await page.getByRole('button', { name: t.next, exact: true }).click();
    await expect(page.locator('[data-review-step-heading]')).toBeFocused();
    const firstSave = reviewSave(page);
    await page
      .getByLabel(t.questions.wentWell!, { exact: true })
      .fill(locale === 'en' ? 'Finished the report early' : 'گزارش را زود تمام کردم');
    expect((await firstSave).status()).toBe(200);
    await expect(page.locator('[data-review-save="saved"]')).toBeVisible();
    await page
      .getByLabel(t.questions.wentBadly!, { exact: true })
      .fill(locale === 'en' ? 'The bank call slipped' : 'تماس با بانک عقب افتاد');
    await page.locator('[data-review-rating] label').nth(3).click();

    // 3) Next focus (leaving the step saves at once).
    const leaveSave = reviewSave(page);
    await page.getByRole('button', { name: t.next, exact: true }).click();
    expect((await leaveSave).status()).toBe(200);
    const focus = locale === 'en' ? 'Call the bank first thing' : 'اول صبح با بانک تماس بگیرم';
    await page.getByLabel(t.questions.nextFocus!, { exact: true }).fill(focus);

    // 4) Finish: complete.
    await page.getByRole('button', { name: t.next, exact: true }).click();
    await expect(page.locator('[data-review-finish]')).toContainText(focus);
    const completed = page.waitForResponse(
      (r) => /\/reviews\/[^/]+\/complete$/.test(r.url()) && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: t.complete, exact: true }).click();
    const answer = await completed;
    expect(answer.status()).toBe(200);
    const body = (await answer.json()) as {
      status: string;
      answers: { nextFocus: string };
      metrics: { plannedTasks: { completionRate: number } };
    };
    expect(body.status).toBe('completed');
    expect(body.answers.nextFocus).toBe(focus);
    expect(body.metrics.plannedTasks.completionRate).toBe(50);
    await expect(page.locator('[data-review-completed]')).toBeVisible();

    // Reload: it opens completed, on the last step, and the history lists it.
    await page.reload();
    await expect(page.locator('[data-review-completed]')).toBeVisible();
    await expect(page.locator('[data-review-finish]')).toContainText(focus);
    const history = page.locator('[data-review-history]');
    await expect(history.locator('[data-review-history-item="completed"]')).toHaveCount(1);
    await expect(history).toContainText(locale === 'en' ? t.history.completed! : 'تکمیل‌شده');
    if (locale === 'fa') await expect(history).toContainText(/[۰-۹]/);
    if (locale === 'en') await shot(page, 'history-en', '[data-review-history]');
  });

  test(`/${locale}: phone at 360 px — the stepper fits, 44 px targets`, async ({ page }) => {
    test.setTimeout(90_000);
    const t = reviews(locale);
    await signUpAndSignIn(page, locale);
    const today = await plannedToday(page, locale);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/${locale}/reviews?kind=weekly&date=${today}`);
    await expect(page.locator('[data-review-metric="completion"]')).toBeVisible();
    await expect(page.locator('[data-review-days]')).toBeVisible();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-reviews]');
    if (locale === 'fa') await shot(page, 'phone-360-fa');
    await page.getByRole('button', { name: t.next, exact: true }).click();
    await expect(page.getByLabel(t.questions.wentWell!, { exact: true })).toBeVisible();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-review-flow]');
  });
}
