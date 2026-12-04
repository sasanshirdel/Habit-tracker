import type { Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, test } from './fixtures';
import {
  PASSWORD,
  addDays,
  apiToday,
  checkIn,
  createHabit as createHabitIn,
  habits,
  signUpAndSignIn,
  uniqueEmail,
} from './habits-helpers';
import { assignPlanByEmail } from './plans';

/**
 * The weekly habit matrix in a real browser against the real API (backlog P3-07, ADR-0035):
 * sign up → create a habit → complete today → enter a count → previous week → edit a past day →
 * archive, in English (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian digits); and a
 * 40-habit account rendering, navigating and recording within a time budget (recorded in the
 * test's annotations).
 *
 * Expected console errors: the signed-out session check (401) before signing in.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

const row = (page: Page, name: string): Locator =>
  page.locator('[data-habit-row]').filter({ has: page.getByText(name, { exact: true }) });
const cellOf = (page: Page, name: string, date: string): Locator =>
  row(page, name).locator(`button[data-date="${date}"]`);
const createHabit = (page: Page, locale: Locale, fields: Parameters<typeof createHabitIn>[2]) =>
  createHabitIn(page, locale, fields, (name) => row(page, name));

for (const locale of ['en', 'fa'] as const) {
  test(`desktop · /${locale}: create → complete today → count → previous week → edit a past day → archive`, async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewports.desktop);
    const t = habits(locale);
    const names =
      locale === 'en'
        ? { read: 'Read 20 pages', water: 'Drink water', unit: 'glasses' }
        : { read: 'خواندن ۲۰ صفحه', water: 'نوشیدن آب', unit: 'لیوان' };

    await signUpAndSignIn(page, locale);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    // Empty state → the create dialog.
    await page.getByRole('button', { name: t.empty.action! }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: t.form.createTitle! })).toBeVisible();
    // Validation: no name → the field error, focused.
    await dialog.getByRole('button', { name: t.form.create! }).click();
    await expect(dialog.getByText(t.form.errors.name!)).toBeVisible();
    await expect(dialog.getByLabel(t.form.name!, { exact: true })).toBeFocused();

    const today = await apiToday(page);
    await createHabit(page, locale, { name: names.read, startsOn: addDays(today, -14) });

    // Complete today: one tap, optimistic, persisted.
    const todayCell = cellOf(page, names.read, today);
    await expect(todayCell).toHaveAttribute('data-status', 'due');
    const answered = checkIn(page);
    await todayCell.click();
    await expect(todayCell).toHaveAttribute('data-status', 'completed');
    expect((await answered).status()).toBe(200);
    await expect(todayCell).toHaveAttribute('aria-pressed', 'true');
    await expect(row(page, names.read).locator('[data-streak]')).toHaveAttribute(
      'data-streak',
      '1',
    );

    // A count habit: enter 5 of 8 glasses in the value editor.
    await page.getByRole('button', { name: t.newHabit }).click();
    await createHabit(page, locale, {
      name: names.water,
      type: 'numeric',
      target: '8',
      unit: names.unit,
      startsOn: addDays(today, -14),
    });
    const waterToday = cellOf(page, names.water, today);
    await waterToday.click();
    const editor = page.getByRole('dialog');
    await editor.getByRole('textbox').fill(locale === 'fa' ? '۵' : '5');
    const counted = checkIn(page);
    await editor.getByRole('button', { name: t.editor.save! }).click();
    expect((await counted).status()).toBe(200);
    await expect(waterToday).toHaveAttribute('data-status', 'progress');
    await expect(waterToday).toBeFocused(); // focus back on the cell
    await expect(waterToday).toContainText(locale === 'fa' ? '۵' : '5');

    // Keyboard: arrows mirror in RTL; Escape closes an editor.
    await waterToday.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(waterToday).toBeFocused();
    const coords = (await waterToday.getAttribute('data-cell'))!.split(':').map(Number);
    await page.keyboard.press(locale === 'fa' ? 'ArrowRight' : 'ArrowLeft');
    await expect(page.locator(':focus')).toHaveAttribute(
      'data-cell',
      `${coords[0]}:${coords[1]! - 1}`,
    );

    // Previous week: a past day, tracked since the start date, can be edited.
    const range = page.locator('[data-week-range]');
    const thisWeek = await range.getAttribute('data-week-range');
    await page.getByRole('button', { name: t.week.previous! }).click();
    await expect(range).toHaveAttribute('data-week-range', addDays(thisWeek!, -7));
    const pastDay = addDays(thisWeek!, -5);
    const pastCell = cellOf(page, names.read, pastDay);
    await expect(pastCell).toHaveAttribute('data-status', 'missed');
    const edited = checkIn(page);
    await pastCell.click();
    expect((await edited).status()).toBe(200);
    await expect(pastCell).toHaveAttribute('data-status', 'completed');
    if (locale === 'fa') {
      // Solar Hijri headers with Persian digits.
      await expect(page.locator('thead th').nth(1)).toContainText(/[۰-۹]/);
      await expect(range).toContainText(/[۰-۹]/);
    }
    // Persisted: after a reload the past day is still completed.
    await page.reload();
    await page.getByRole('button', { name: t.week.previous! }).click();
    await expect(cellOf(page, names.read, pastDay)).toHaveAttribute('data-status', 'completed');
    await page.getByRole('button', { name: t.week.thisWeek! }).click();

    // Archive from the row menu; it moves to the archived list and can be restored.
    await page.getByRole('button', { name: t.row.actions!.replace('{habit}', names.read) }).click();
    await page.getByRole('menuitem', { name: t.row.archive! }).click();
    await expect(row(page, names.read)).toHaveCount(0);
    await page.getByRole('button', { name: t.archived.show! }).click();
    const restore = page.getByRole('button', {
      name: t.archived.restoreLabel!.replace('{habit}', names.read),
    });
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(row(page, names.read)).toBeVisible();
  });
}

test('desktop · /en: 40 habits render, navigate and record within budget', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize(viewports.desktop);
  await page.goto('/en/auth/sign-in');
  const email = uniqueEmail('perf');
  // 40 active habits is above the free limit (ADR-0075): register, then put the user on pro.
  await page.evaluate(
    async ({ api, email, password }) => {
      await fetch(`${api}/auth/register`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, locale: 'en', timezone: 'UTC' }),
      });
    },
    { api: E2E_API_BASE_URL, email, password: PASSWORD },
  );
  await assignPlanByEmail(email);
  // Seeded through the API (the UI journeys above cover creating habits).
  const seeded = await page.evaluate(
    async ({ api, email, password }) => {
      const send = (method: string, path: string, body?: unknown, csrf?: string) =>
        fetch(`${api}${path}`, {
          method,
          credentials: 'include',
          headers: {
            'content-type': 'application/json',
            ...(csrf ? { 'x-csrf-token': csrf } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      const login = await send('POST', '/auth/login', { email, password });
      const { csrfToken } = (await login.json()) as { csrfToken: string };
      const today = ((await (await send('GET', '/habits/week')).json()) as { today: string }).today;
      const start = new Date(`${today}T00:00:00Z`);
      start.setUTCDate(start.getUTCDate() - 20);
      const startsOn = start.toISOString().slice(0, 10);
      let created = 0;
      for (let i = 0; i < 40; i++) {
        const res = await send(
          'POST',
          '/habits',
          {
            name: `Habit ${String(i + 1).padStart(2, '0')}`,
            type: i % 4 === 1 ? 'numeric' : 'binary',
            ...(i % 4 === 1 ? { unit: 'reps', target: { comparison: 'at_least', value: 10 } } : {}),
            schedule: { kind: 'daily' },
            startsOn,
          },
          csrfToken,
        );
        if (res.status === 201) created++;
      }
      return { created, today };
    },
    { api: E2E_API_BASE_URL, email, password: PASSWORD },
  );
  expect(seeded.created).toBe(40);

  let started = Date.now();
  await page.goto('/en/habits');
  await expect(page.locator('[data-habit-matrix]')).toHaveAttribute('data-rows', '40');
  await expect(page.locator('[data-habit-row]')).toHaveCount(40);
  const firstRender = Date.now() - started;

  const range = page.locator('[data-week-range]');
  const from = await range.getAttribute('data-week-range');
  started = Date.now();
  await page.getByRole('button', { name: habits('en').week.previous! }).click();
  await expect(range).toHaveAttribute('data-week-range', addDays(from!, -7));
  await expect(page.locator('[data-habit-row]')).toHaveCount(40);
  const navigate = Date.now() - started;
  await page.getByRole('button', { name: habits('en').week.thisWeek! }).click();
  await expect(range).toHaveAttribute('data-week-range', from!);

  // One tap shows at once (optimistic), before the API answers.
  const cell = cellOf(page, 'Habit 40', seeded.today);
  started = Date.now();
  await cell.click();
  await expect(cell).toHaveAttribute('data-status', 'completed');
  const tap = Date.now() - started;

  testInfo.annotations.push({
    type: 'performance',
    description: `40 habits: first render ${firstRender} ms, previous week ${navigate} ms, tap → completed ${tap} ms`,
  });
  console.warn(
    `[habits perf] first render ${firstRender} ms, previous week ${navigate} ms, tap ${tap} ms`,
  );
  expect(firstRender).toBeLessThan(5_000);
  expect(navigate).toBeLessThan(3_000);
  expect(tap).toBeLessThan(1_000);
});

test('tablet · /en: from md the matrix renders and scrolls inside its frame; the page does not overflow', async ({
  page,
}) => {
  await page.setViewportSize(viewports.tablet);
  await page.goto('/en/auth/sign-in');
  const email = uniqueEmail('tablet');
  const status = await page.evaluate(
    async ({ api, email, password }) => {
      const send = (path: string, body: unknown, csrf?: string) =>
        fetch(`${api}${path}`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'content-type': 'application/json',
            ...(csrf ? { 'x-csrf-token': csrf } : {}),
          },
          body: JSON.stringify(body),
        });
      await send('/auth/register', { email, password, locale: 'en', timezone: 'UTC' });
      const { csrfToken } = (await (await send('/auth/login', { email, password })).json()) as {
        csrfToken: string;
      };
      return (
        await send(
          '/habits',
          { name: 'Stretch', type: 'binary', schedule: { kind: 'daily' } },
          csrfToken,
        )
      ).status;
    },
    { api: E2E_API_BASE_URL, email, password: PASSWORD },
  );
  expect(status).toBe(201);
  await page.goto('/en/habits');
  await expect(page.locator('[data-habit-row]')).toHaveCount(1);
  const sizes = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('[data-matrix-scroll]')!;
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      frame: frame.scrollWidth - frame.clientWidth,
    };
  });
  expect(sizes.page).toBeLessThanOrEqual(0);
  expect(sizes.frame).toBeGreaterThanOrEqual(0);
  await expect(page.locator('[data-habits-view]')).toHaveAttribute('data-habits-view', 'matrix');
});
