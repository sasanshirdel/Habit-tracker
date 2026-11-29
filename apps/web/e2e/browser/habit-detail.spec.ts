import type { Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, checkIn, createHabit, habits, signUpAndSignIn } from './habits-helpers';

/**
 * The habit detail page in a real browser against the real API (backlog P3-09, ADR-0037), in
 * English (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian digits): sign up → create a
 * habit → complete today on the matrix → open its detail page → see the streak → edit past days
 * from the history calendar (streak grows) → add a private note → see it, and the check-ins, in
 * the activity log; the heatmap is a keyboard grid; the page fits a 360 px phone without
 * scrolling sideways; an unknown habit shows the not-found state.
 *
 * Expected console errors: the signed-out session check (401) before signing in, and the 404 of
 * the unknown habit.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type DetailMessages = {
  stats: Record<string, string>;
  calendar: Record<string, string>;
  notes: Record<string, string>;
  activity: Record<string, string>;
  notFound: Record<string, string>;
  heatmap: Record<string, string>;
};
const detail = (locale: Locale) =>
  (messages(locale).habits as unknown as { detail: DetailMessages }).detail;

const row = (page: Page, name: string): Locator =>
  page.locator('[data-habit-row]').filter({ has: page.getByText(name, { exact: true }) });

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** A day of the history calendar, going back one month when it is in the previous one. */
async function calendarDay(page: Page, locale: Locale, date: string): Promise<Locator> {
  const day = page.locator(`[data-calendar-day="${date}"]`);
  if ((await day.count()) === 0) {
    await page.getByRole('button', { name: detail(locale).calendar.previous! }).click();
  }
  await expect(day).not.toHaveAttribute('data-status', 'loading');
  return day;
}

const digits = (locale: Locale, n: number) =>
  new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US').format(n);

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: matrix → detail → streak → edit past days → note → activity, and 360 px`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewports.desktop);
    const t = habits(locale);
    const d = detail(locale);
    const name = locale === 'en' ? 'Stretch' : 'کشش';
    const note =
      locale === 'en' ? 'Easier after a short walk.' : 'بعد از یک پیاده‌روی کوتاه آسان‌تر بود.';

    await signUpAndSignIn(page, locale);
    await page.goto(`/${locale}/habits`);
    await page.getByRole('button', { name: t.empty.action! }).click();
    const today = await apiToday(page);
    await createHabit(page, locale, { name, startsOn: addDays(today, -20) }, (n) => row(page, n));

    // Complete today on the matrix.
    const answered = checkIn(page);
    await row(page, name).locator(`button[data-date="${today}"]`).click();
    expect((await answered).status()).toBe(200);

    // Open the detail page from the habit's name.
    await row(page, name).locator('[data-habit-link]').click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/habits/[0-9a-f-]{36}$`));
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    const current = page.locator('[data-stat="current"]');
    await expect(current).toContainText(digits(locale, 1));

    // Edit two past days from the history calendar: the streak grows to 3.
    for (const offset of [-1, -2]) {
      const date = addDays(today, offset);
      const day = await calendarDay(page, locale, date);
      await expect(day).toHaveAttribute('data-status', 'missed');
      await day.click();
      const saved = checkIn(page);
      await page
        .locator('[data-yes-no-editor]')
        .getByRole('button', { name: d.calendar.markDone!, exact: true })
        .click();
      expect((await saved).status()).toBe(200);
      await expect(day).toHaveAttribute('data-status', 'completed');
    }
    await expect(current).toContainText(digits(locale, 3));
    // Future days are inert.
    const tomorrow = page.locator(`[data-calendar-day="${addDays(today, 1)}"]`);
    if ((await tomorrow.count()) > 0)
      await expect(tomorrow).toHaveAttribute('aria-disabled', 'true');

    // The heatmap is a keyboard grid with one tab stop on today.
    const grid = page.getByRole('grid');
    const todayCell = grid.locator(`[data-heat-date="${today}"]`);
    await expect(todayCell).toHaveAttribute('tabindex', '0');
    await todayCell.focus();
    await page.keyboard.press('ArrowUp');
    await expect(grid.locator(`[data-heat-date="${addDays(today, -1)}"]`)).toBeFocused();
    await expect(grid.locator(`[data-heat-date="${addDays(today, -1)}"]`)).toHaveAttribute(
      'data-status',
      'completed',
    );

    // A private note, then the activity log shows it and the check-ins.
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/notes') && r.request().method() === 'POST',
    );
    await page.getByLabel(d.notes.label!).fill(note);
    await page.getByRole('button', { name: d.notes.add! }).click();
    expect((await created).status()).toBe(201);
    await expect(page.locator('[data-note]').getByText(note)).toBeVisible();
    const activity = page.locator('[data-habit-activity]');
    await expect(activity.locator('[data-activity="note"]').first()).toContainText(note);
    await expect(activity.locator('[data-activity="check_in"]')).toHaveCount(3);
    await expect(activity.locator('[data-activity="created"]')).toHaveCount(1);
    await expectNoPageOverflow(page);

    // The same page on a 360 px phone: stacked, no sideways scroll.
    await page.setViewportSize({ width: 360, height: 740 });
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await expect(page.locator('[data-heatmap]')).toBeVisible();
    await expect(page.locator('[data-habit-activity]')).toBeVisible();
    await expectNoPageOverflow(page);
  });
}

test.describe('unknown habit', () => {
  test.use({
    expectedConsoleErrors: [
      /Failed to load resource: the server responded with a status of 40[14]/,
    ],
  });
  test('shows the not-found state (the API answers 404)', async ({ page }) => {
    await signUpAndSignIn(page, 'en');
    const missing = page.waitForResponse(
      (r) => r.url().startsWith(`${E2E_API_BASE_URL}/habits/`) && r.status() === 404,
    );
    await page.goto('/en/habits/00000000-0000-4000-8000-00000000dead');
    await missing;
    await expect(
      page.getByRole('heading', { level: 2, name: detail('en').notFound.title! }),
    ).toBeVisible();
    await page.getByRole('link', { name: detail('en').notFound.back! }).click();
    await expect(page).toHaveURL('/en/habits');
  });
});
