import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, locales, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Sync conflicts (backlog P8-03, ADR-0069) in a real Chromium, in English (LTR) and Persian (RTL):
 * a task completed offline is changed in another browser context meanwhile; back online, the
 * queued change (sent with `expectedVersion`) is refused with 409 `VERSION_CONFLICT`, listed as
 * "Changed elsewhere" with the server's status, and resolved with "Apply mine" (en) or "Keep
 * server" (fa). Nothing is overwritten or dropped silently.
 *
 * `SYNC_SHOTS=<dir>` (or `OQ_SHOTS`) saves screenshots for review.
 */
test.use({
  storageState: SIGNED_OUT,
  // One pattern: the signed-out session check (401), requests failing while offline, and the
  // refused stale write (409).
  expectedConsoleErrors: [
    /Failed to load resource|ERR_INTERNET_DISCONNECTED|Failed to fetch|status of 40[19]/,
  ],
});

const SHOTS = process.env.SYNC_SHOTS ?? process.env.OQ_SHOTS;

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

interface TaskJson {
  id: string;
  version: number;
  status: string;
}

/** A second, online browser context signed in as the same user: "another device". */
async function elsewhere(
  browser: Browser,
  context: BrowserContext,
  origin: string,
  locale: Locale,
) {
  const other = await browser.newContext({ storageState: await context.storageState() });
  const page = await other.newPage();
  await page.goto(`${origin}/${locale}/tasks`);
  return { other, page };
}

const status = (page: Page): Locator => page.locator('[data-offline-status]');
const taskCheckbox = (page: Page, id: string): Locator =>
  page.locator(`[data-task-row="${id}"] [data-task-complete]`);

async function expectTouchTarget(locator: Locator): Promise<void> {
  const box = (await locator.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(43.5);
  expect(box.height).toBeGreaterThanOrEqual(43.5);
}

for (const locale of locales) {
  test.describe(`${locale}`, () => {
    test('a task changed elsewhere while offline is shown as a conflict and resolved', async ({
      page,
      context,
      browser,
    }) => {
      test.setTimeout(90_000);
      const t = sync(locale);
      const statuses = taskStatuses(locale);
      await signUpAndSignIn(page, locale);
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
      const title = locale === 'en' ? 'Write the report' : 'نوشتن گزارش';
      const task = await api<TaskJson>(page, 'POST', '/tasks', { title });

      await page.goto(`/${locale}/tasks`);
      const box = taskCheckbox(page, task.id);
      await expect(box).not.toBeChecked();

      // Offline here: complete the task (queued against version 1).
      await context.setOffline(true);
      await box.click();
      await expect(box).toBeChecked();
      await expect(status(page)).toHaveAttribute('data-offline-pending', '1');

      // Meanwhile on another device: the task is moved to "in progress" (version 2).
      const { other, page: otherPage } = await elsewhere(
        browser,
        context,
        new URL(page.url()).origin,
        locale,
      );
      await api(otherPage, 'PATCH', `/tasks/${task.id}`, {
        status: 'in_progress',
        expectedVersion: task.version,
      });
      await other.close();

      // Back online: the stale change is refused and shown, not applied.
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(status(page)).toHaveAttribute('data-offline-conflicts', '1', {
        timeout: 15_000,
      });
      await expect(status(page)).toHaveAttribute('data-offline-pending', '0');
      // The toast says so (its text without the count).
      await expect(
        page
          .getByText(locale === 'en' ? 'conflicts with an edit made elsewhere' : 'تداخل دارد')
          .first(),
      ).toBeVisible();
      const server = await api<TaskJson>(page, 'GET', `/tasks/${task.id}`);
      expect(server).toMatchObject({ status: 'in_progress', version: 2 });

      if (locale === 'fa') await page.setViewportSize({ width: 360, height: 800 });
      await status(page).click();
      const list = page.locator('[data-offline-conflicts-list]');
      await expect(list).toBeVisible();
      await expect(list).toContainText(t.conflictTitle!);
      const item = list.locator('[data-offline-conflict-item]');
      await expect(item).toContainText(title);
      await expect(item).toContainText(statuses.completed!);
      await expect(item).toContainText(statuses.in_progress!);
      await settled(page);
      await expectTouchTarget(item.locator('[data-offline-keep-server]'));
      await expectTouchTarget(item.locator('[data-offline-apply-mine]'));
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
      await shot(page, locale === 'en' ? 'conflict-en-desktop' : 'conflict-fa-360');

      if (locale === 'en') {
        // "Apply mine": sent again against the server's version; the task ends up completed.
        await item.getByRole('button', { name: t.applyMine!, exact: true }).click();
        await expect(status(page)).toHaveCount(0, { timeout: 15_000 });
        await expect
          .poll(async () => (await api<TaskJson>(page, 'GET', `/tasks/${task.id}`)).status)
          .toBe('completed');
        await expect(taskCheckbox(page, task.id)).toBeChecked();
      } else {
        // "Keep server": the queued change is dropped; the server's "in progress" stays.
        await item.getByRole('button', { name: t.keepServer!, exact: true }).click();
        await expect(status(page)).toHaveCount(0, { timeout: 15_000 });
        expect(await api<TaskJson>(page, 'GET', `/tasks/${task.id}`)).toMatchObject({
          status: 'in_progress',
          version: 2,
        });
        await expect(taskCheckbox(page, task.id)).not.toBeChecked();
      }
    });
  });
}
