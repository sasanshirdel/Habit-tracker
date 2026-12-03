import type { Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, locales, viewports, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The offline queue (backlog P8-02, ADR-0068) in a real Chromium with real IndexedDB, in English
 * (LTR) and Persian (RTL): writes made offline (`context.setOffline`) update the screen at once,
 * wait in the queue with a pending count, and are replayed in order when the browser is back
 * online; a refused write (4xx) is listed with Retry / Discard; this week's snapshot is shown
 * ("offline — last updated") when the API cannot be reached; signing out deletes the device's
 * offline data. No service worker is needed: the page stays open while offline.
 *
 * `OQ_SHOTS=<dir>` saves screenshots for review.
 */
test.use({
  storageState: SIGNED_OUT,
  // One pattern (`test.use` reads a longer array as a fixture tuple): the signed-out session
  // check (401), requests failing while offline or aborted, and the refused write (404).
  expectedConsoleErrors: [
    /Failed to load resource|ERR_INTERNET_DISCONNECTED|Failed to fetch|status of 40[14]/,
  ],
});

const SHOTS = process.env.OQ_SHOTS;
/** Waits until no animation runs (the popover zooms in: measuring mid-animation reads ~95 %). */
async function settled(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .getAnimations()
            .filter(
              (a) =>
                a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity,
            ).length,
      ),
    )
    .toBe(0);
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await settled(page);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

type SyncMessages = Record<string, string>;
const sync = (locale: Locale) => messages(locale).offlineSync as unknown as SyncMessages;
const taskStatuses = (locale: Locale) =>
  (messages(locale).tasks as unknown as { statuses: Record<string, string> }).statuses;

/** A JSON call to the API from the page, with the session's CSRF token for writes. */
async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const { status, json } = await page.evaluate(
    async ({ base, method, path, body }) => {
      const headers: Record<string, string> = {};
      if (method !== 'GET') {
        const session = await fetch(`${base}/auth/session`, { credentials: 'include' });
        headers['x-csrf-token'] = ((await session.json()) as { csrfToken: string }).csrfToken;
        if (body !== undefined) headers['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${path}`, {
        method,
        credentials: 'include',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: res.status,
        json: res.status === 204 ? null : ((await res.json()) as unknown),
      };
    },
    { base: E2E_API_BASE_URL, method, path, body },
  );
  expect(status, `${method} ${path}`).toBeLessThan(300);
  return json as T;
}

interface Seed {
  today: string;
  habitName: string;
  taskId: string;
  taskTitle: string;
  taskVersion: number;
}

async function seed(page: Page, locale: Locale): Promise<Seed> {
  const today = await apiToday(page);
  const habitName = locale === 'en' ? 'Stretch' : 'کشش';
  await api(page, 'POST', '/habits', {
    name: habitName,
    type: 'binary',
    schedule: { kind: 'daily' },
    startsOn: addDays(today, -3),
  });
  const taskTitle = locale === 'en' ? 'Pay the rent' : 'پرداخت اجاره';
  const task = await api<{ id: string; version: number }>(page, 'POST', '/tasks', {
    title: taskTitle,
  });
  return { today, habitName, taskId: task.id, taskTitle, taskVersion: task.version };
}

const status = (page: Page): Locator => page.locator('[data-offline-status]');
const habitCell = (page: Page, name: string, date: string): Locator =>
  page
    .locator('[data-habit-row]')
    .filter({ has: page.getByText(name, { exact: true }) })
    .locator(`button[data-date="${date}"]`);
const taskCheckbox = (page: Page, id: string): Locator =>
  page.locator(`[data-task-row="${id}"] [data-task-complete]`);

async function offlineDatabases(page: Page): Promise<string[]> {
  return page.evaluate(async () =>
    (await indexedDB.databases())
      .map((db) => db.name ?? '')
      .filter((name) => name.startsWith('habit-offline-')),
  );
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

async function expectTouchTarget(locator: Locator): Promise<void> {
  const box = (await locator.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(43.5);
  expect(box.height).toBeGreaterThanOrEqual(43.5);
}

for (const locale of locales) {
  test.describe(`${locale}`, () => {
    test('offline writes update at once, wait in the queue and replay when back online', async ({
      page,
      context,
    }) => {
      test.setTimeout(90_000);
      const t = sync(locale);
      await signUpAndSignIn(page, locale);
      const s = await seed(page, locale);
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);

      // ── Tasks: complete one and quick-capture a note while offline ──
      await page.goto(`/${locale}/tasks`);
      const box = taskCheckbox(page, s.taskId);
      await expect(box).not.toBeChecked();
      await context.setOffline(true);
      await box.click();
      await expect(box).toBeChecked();
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');
      await expect(status(page)).toContainText(locale === 'en' ? '1' : '۱');
      await expectTouchTarget(status(page));
      if (locale === 'en') {
        await page.locator('[data-capture-open="header"]').click();
        const dialog = page.locator('[data-capture-dialog]');
        await dialog.locator('textarea').fill('Call the plumber');
        await dialog.locator('[data-capture-save]').click();
        await expect(dialog).toBeHidden();
        const capture = messages(locale).capture as unknown as Record<string, string>;
        await expect(page.getByText(capture.savedOffline!, { exact: true })).toBeVisible();
        await expect(status(page)).toHaveAttribute('data-offline-pending', '2');
      }
      // The indicator on a 360 px phone (fa): still in the banner, still a 44 px target.
      if (locale === 'fa') {
        await page.setViewportSize({ width: 360, height: 800 });
        await expectTouchTarget(status(page));
        await expectNoPageOverflow(page);
      }
      await status(page).click();
      const panel = page.locator('[data-offline-panel]');
      await expect(panel).toBeVisible();
      await expect(panel.locator('[data-offline-pending-text]')).toContainText(
        locale === 'en' ? '2' : '۱',
      );
      await shot(page, locale === 'en' ? 'pending-en-desktop' : 'pending-fa-360');
      await page.keyboard.press('Escape');

      // Back online: replayed in order, the count clears, the server has both writes.
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(status(page)).toHaveCount(0, { timeout: 15_000 });
      const tasks = await api<{ data: { id: string; status: string }[] }>(
        page,
        'GET',
        '/tasks?state=active&status=completed',
      );
      expect(tasks.data.map((task) => task.id)).toContain(s.taskId);
      if (locale === 'en') {
        const captures = await api<{ data: { text: string }[] }>(
          page,
          'GET',
          '/captures?status=inbox&limit=10',
        );
        expect(captures.data.map((c) => c.text)).toEqual(['Call the plumber']);
      }

      // ── Habits: check in offline, reload while the API is unreachable ──
      await page.setViewportSize(viewports.desktop);
      await page.goto(`/${locale}/habits`);
      const cell = habitCell(page, s.habitName, s.today);
      await expect(cell).toHaveAttribute('data-status', 'due');
      // Let the snapshot of this week be saved.
      await expect.poll(() => offlineDatabases(page)).toHaveLength(1);
      await context.setOffline(true);
      await cell.click();
      await expect(cell).toHaveAttribute('data-status', 'completed');
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');

      // The API's habits routes stay unreachable: the queued write survives a reload (IndexedDB)
      // and the screen is drawn from the snapshot with the pending check-in applied.
      await page.route(`${E2E_API_BASE_URL}/habits/**`, (route) =>
        route.abort('internetdisconnected'),
      );
      await context.setOffline(false);
      await page.reload();
      await expect(page.locator('[data-offline-snapshot]')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-offline-snapshot]')).toContainText(
        t.snapshotNote!.split(/[—،]/)[0]!.trim(),
      );
      await expect(habitCell(page, s.habitName, s.today)).toHaveAttribute(
        'data-status',
        'completed',
      );
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');

      // The API is reachable again: "Sync now" sends it.
      await page.unroute(`${E2E_API_BASE_URL}/habits/**`);
      await status(page).click();
      await page.getByRole('button', { name: t.syncNow!, exact: true }).click();
      await expect(status(page)).toHaveCount(0, { timeout: 15_000 });
      const week = await api<{
        habits: { habit: { name: string }; days: { date: string; status: string }[] }[];
      }>(page, 'GET', '/habits/week');
      const day = week.habits[0]!.days.find((d) => d.date === s.today)!;
      expect(day.status).toBe('completed');
    });

    test('a refused write is listed with Retry and Discard', async ({ page, context }) => {
      test.setTimeout(60_000);
      const t = sync(locale);
      await signUpAndSignIn(page, locale);
      const s = await seed(page, locale);
      await page.goto(`/${locale}/tasks`);
      const box = taskCheckbox(page, s.taskId);
      await expect(box).toBeVisible();
      // Deleted elsewhere: the queued completion will be refused (404).
      await api(page, 'DELETE', `/tasks/${s.taskId}?expectedVersion=${s.taskVersion}`);
      await context.setOffline(true);
      await box.click();
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(status(page)).toHaveAttribute('data-offline-failed', '1', { timeout: 15_000 });
      await expect(status(page)).toHaveAttribute('data-offline-pending', '0');

      await status(page).click();
      const item = page.locator('[data-offline-failed-item="task.setStatus"]');
      await expect(item).toContainText(taskStatuses(locale).completed!);
      await settled(page);
      await expectTouchTarget(item.locator('[data-offline-retry]'));
      await expectTouchTarget(item.locator('[data-offline-discard]'));
      // Retry is refused again and stays listed.
      await item.locator('[data-offline-retry]').click();
      await expect(status(page)).toHaveAttribute('data-offline-failed', '1');
      if (locale === 'en') await shot(page, 'failed-en-desktop');
      await item.getByRole('button', { name: t.discard! }).click();
      await expect(status(page)).toHaveCount(0);
    });

    test('signing out deletes the offline data, unsynced writes included', async ({
      page,
      context,
    }) => {
      test.setTimeout(60_000);
      await signUpAndSignIn(page, locale);
      const s = await seed(page, locale);
      await page.goto(`/${locale}/habits`);
      const cell = habitCell(page, s.habitName, s.today);
      await expect(cell).toHaveAttribute('data-status', 'due');
      await expect.poll(() => offlineDatabases(page)).toHaveLength(1);
      await context.setOffline(true);
      await cell.click();
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');
      // Keep it unsent, then sign out.
      await page.route(`${E2E_API_BASE_URL}/habits/**`, (route) =>
        route.abort('internetdisconnected'),
      );
      await context.setOffline(false);
      const auth = messages(locale).auth as unknown as { session: Record<string, string> };
      await page.getByRole('button', { name: auth.session.account! }).click();
      await page.getByRole('menuitem', { name: auth.session.signOut! }).click();
      await expect(page).toHaveURL(`/${locale}/auth/sign-in`);
      await expect.poll(() => offlineDatabases(page)).toEqual([]);
    });
  });
}
