import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The planner in a real browser against the real API (backlog P4-07, ADR-0045), in English (LTR,
 * Gregorian) and Persian (RTL, Solar Hijri, Persian digits): schedule a task from the tray by
 * keyboard (Space, arrows, Enter; focus returns to the new block), move it to the next day by
 * keyboard (the arrow mirrored in RTL), schedule another task with the "Schedule…" dialog onto a
 * busy slot and see the overlap flagged in words; the day view; then the phone at 360 px — the
 * day view only, no sideways scrolling, 44 px targets.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type PlannerMessages = {
  tray: Record<string, string>;
  dialog: Record<string, string>;
  conflicts: Record<string, string>;
  views: Record<string, string>;
};
const planner = (locale: Locale) => messages(locale).planner as unknown as PlannerMessages;
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');

const SHOTS = process.env.PLANNER_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

const MIN_TARGET = 44;

/** POSTs to the API as the signed-in user (with the CSRF token); answers the JSON body. */
async function apiPost<T>(page: Page, path: string, body: unknown): Promise<T> {
  const { status, json } = await page.evaluate(
    async ({ api, path, body }) => {
      const csrf = (
        (await (await fetch(`${api}/auth/session`, { credentials: 'include' })).json()) as {
          csrfToken: string;
        }
      ).csrfToken;
      const res = await fetch(`${api}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as unknown };
    },
    { api: E2E_API_BASE_URL, path, body },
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

/** Every visible control in `scope` is at least 44×44 px (polled: dialogs animate in). */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              for (const el of root.querySelectorAll<HTMLElement>(
                'button, a[href], select, textarea, input:not([type="checkbox"])',
              )) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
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

const blockWrite = (page: Page, method: 'POST' | 'PATCH') =>
  page.waitForResponse((r) => /\/planner\/blocks/.test(r.url()) && r.request().method() === method);

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: schedule by keyboard and by dialog, see a conflict, week and day views`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = planner(locale);
    const first = locale === 'en' ? 'Write the report' : 'نوشتن گزارش';
    const second = locale === 'en' ? 'Call the bank' : 'تماس با بانک';
    const meeting = locale === 'en' ? 'Team meeting' : 'جلسهٔ تیم';

    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    const a = await apiPost<{ id: string }>(page, '/tasks', { title: first, estimatedMinutes: 60 });
    await apiPost(page, '/tasks', { title: second, estimatedMinutes: 30 });
    await apiPost(page, '/planner/blocks', {
      date: today,
      startMinute: 840,
      endMinute: 900,
      kind: 'event',
      title: meeting,
    });

    await page.goto(`/${locale}/planner?view=week&date=${today}`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    const week = page.locator('[data-planner-board]:visible');
    await expect(week.locator('[data-planner-day]')).toHaveCount(7);
    await expect(page.locator('[data-planner-conflicts="0"]')).toBeVisible();

    // Keyboard: pick the task up from the tray, two quarter hours later, drop → a new block.
    const trayHandle = week.locator(`[data-planner-task-handle="${a.id}"]`);
    await trayHandle.focus();
    await page.keyboard.press('Space');
    await expect(week.locator(`[data-planner-day="${today}"] [data-planner-ghost]`)).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const created = blockWrite(page, 'POST');
    await page.keyboard.press('Enter');
    const answer = await created;
    expect(answer.status()).toBe(201);
    const block = (await answer.json()) as { id: string; startMinute: number; endMinute: number };
    expect(block.endMinute - block.startMinute).toBe(60);
    expect(block.startMinute).toBe(570);
    await expect(page.locator(`[data-planner-handle="${block.id}"]`).first()).toBeFocused();
    await expect(page.locator('[data-planner-live]').first()).not.toBeEmpty();
    await expect(week.locator(`[data-planner-task="${a.id}"]`)).toHaveCount(0);

    // Keyboard move to the next day of the week (ArrowLeft in RTL), when the week has one.
    const dates = await week
      .locator('[data-planner-day]')
      .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.plannerDay!));
    const next = dates[dates.indexOf(today) + 1];
    if (next) {
      await page.keyboard.press('Space');
      await page.keyboard.press(locale === 'fa' ? 'ArrowLeft' : 'ArrowRight');
      const moved = blockWrite(page, 'PATCH');
      await page.keyboard.press('Enter');
      const patch = await moved;
      expect(patch.status()).toBe(200);
      expect(((await patch.json()) as { date: string }).date).toBe(next);
      await expect(
        week.locator(`[data-planner-day="${next}"] [data-planner-block="${block.id}"]`),
      ).toBeVisible();
      await expect(page.locator(`[data-planner-handle="${block.id}"]`).first()).toBeFocused();
    }

    // Dialog: schedule the other task onto the meeting's half hour → overlap, flagged in words.
    await week
      .getByRole('button', { name: fill(t.tray.scheduleLabel!, { title: second }) })
      .click();
    const dialog = page.locator('[data-planner-block-dialog]');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(t.dialog.start!, { exact: true }).fill('14:30');
    await dialog.getByLabel(t.dialog.end!, { exact: true }).fill('15:00');
    const scheduled = blockWrite(page, 'POST');
    await dialog.getByRole('button', { name: t.dialog.save!, exact: true }).click();
    expect((await scheduled).status()).toBe(201);
    await expect(dialog).toBeHidden();
    const conflicts = page.locator('[data-planner-conflicts="1"]');
    await expect(conflicts).toBeVisible();
    await expect(conflicts).toContainText(t.conflicts.overlap!);
    await expect(conflicts).toContainText(meeting);
    await expect(week.locator('[data-planner-conflict="overlap"]')).toHaveCount(2);
    if (locale === 'fa') {
      await expect(week.locator('[data-planner-day-header]').first()).toContainText(/[۰-۹]/);
    }
    await shot(page, `week-${locale}-desktop`);
    if (SHOTS && locale === 'en') {
      await page.locator('[data-planner]').screenshot({ path: `${SHOTS}/conflict-en.png` });
    }

    // The day view: one day; in fa the hours read in Persian digits.
    await page.getByRole('button', { name: t.views.day!, exact: true }).click();
    await expect(page).toHaveURL(/view=day/);
    await expect(page.locator('[data-planner-board]:visible [data-planner-day]')).toHaveCount(1);
    if (locale === 'fa') {
      await expect(page.locator('[data-planner-board]:visible')).toContainText('۱۴:۳۰');
      await shot(page, 'day-fa-rtl');
    }
  });

  test(`/${locale}: phone at 360 px — day view only, Schedule… dialog, 44 px targets`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const t = planner(locale);
    const title = locale === 'en' ? 'Renew passport' : 'تمدید گذرنامه';
    await signUpAndSignIn(page, locale);
    const today = await apiToday(page);
    await apiPost(page, '/tasks', { title, estimatedMinutes: 45 });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/${locale}/planner?view=week&date=${today}`);
    const board = page.locator('[data-planner-board]:visible');
    await expect(board).toHaveCount(1);
    await expect(board.locator('[data-planner-day]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: t.views.week!, exact: true })).toBeHidden();
    await expect(board.locator('[data-planner-task-handle]')).toBeHidden();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-planner-tray]');

    await board.getByRole('button', { name: fill(t.tray.scheduleLabel!, { title }) }).click();
    const dialog = page.locator('[data-planner-block-dialog]');
    await expect(dialog).toBeVisible();
    await expectTouchTargets(page, '[data-planner-block-dialog]');
    const created = blockWrite(page, 'POST');
    await dialog.getByRole('button', { name: t.dialog.save!, exact: true }).click();
    expect((await created).status()).toBe(201);
    await expect(dialog).toBeHidden();
    await expect(board.locator('[data-planner-block]')).toHaveCount(1);
    await expect(board.locator('[data-planner-tray-empty]')).toBeVisible();
    await expectNoPageOverflow(page);
    if (locale === 'fa') await shot(page, 'phone-360-fa');
  });
}
