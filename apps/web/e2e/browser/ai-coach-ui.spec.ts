import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, viewports, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * The AI coach screen in a real browser against the real API (backlog P7-05, ADR-0065). The
 * suite's API runs the deterministic, offline `fake` provider (never a real one, no network): a
 * plain message gets a fixed answer, and a line such as `create task: …` / `کار بساز: …` becomes a
 * proposed `create_task` action (ADR-0064) that does nothing until it is confirmed here.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[13]/],
});

type Tree = { [key: string]: string | Tree };
const ct = (locale: Locale) => (messages(locale) as unknown as Tree).coach as Tree;
const s = (tree: Tree, ...path: string[]) =>
  path.reduce<string | Tree>((node, key) => (node as Tree)[key]!, tree) as string;

const SHOTS = process.env.AI_COACH_UI_SHOTS;
const MIN_TARGET = 44;
const PHONE = { width: 360, height: 780 };

async function shot(page: Page, name: string, fullPage = true) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
  );
  // A full-page shot starts at the top, so the sticky header does not float over the content.
  if (fullPage) await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
  );
}

/** Calls the API from the page with the session's CSRF token (test data setup). */
async function apiCall(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ({ api, method, path, body }) => {
      const session = (await (
        await fetch(`${api}/auth/session`, { credentials: 'include' })
      ).json()) as { csrfToken: string };
      const res = await fetch(`${api}${path}`, {
        method,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as unknown };
    },
    { api: E2E_API_BASE_URL, method, path, body },
  );
}

/** The opt-in of Settings → AI coach (ADR-0063), seeded through the API. */
async function optIn(page: Page) {
  const res = await apiCall(page, 'PUT', '/ai/settings', { enabled: true, consent: true });
  expect(res.status).toBe(200);
}

/** Types a message and sends it with Enter; resolves once the answer is on screen. */
async function ask(page: Page, text: string) {
  const box = page.locator('#coach-message');
  await box.fill(text);
  const answered = page.waitForResponse(
    (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
  );
  await box.press('Enter');
  expect((await answered).status()).toBe(201);
  await expect(page.locator('[data-coach-status="idle"]')).toBeAttached();
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
}

test.describe('AI coach screen · en desktop', () => {
  test('ask, confirm a proposed task, reject one, rename, archive and delete', async ({ page }) => {
    const t = ct('en');
    await page.setViewportSize(viewports.desktop);
    await signUpAndSignIn(page, 'en');
    await optIn(page);

    // In the app navigation.
    await page
      .getByRole('link', { name: (messages('en').nav as Record<string, string>).coach! })
      .first()
      .click();
    await expect(page).toHaveURL('/en/coach');
    await expect(page.locator('[data-coach-state="ready"]')).toBeVisible();
    await expect(page.locator('[data-coach-disclaimer]')).toHaveText(s(t, 'disclaimer'));
    await expect(page.locator('[data-coach-suggestions]')).toBeVisible();

    // A first message creates the conversation and gets the fake provider's answer.
    await ask(page, 'How are my habits going this week?');
    await expect(page).toHaveURL(/\/en\/coach\?c=[0-9a-f-]{36}$/);
    const assistant = page.locator('[data-message-role="assistant"]');
    await expect(assistant).toHaveCount(1);
    await expect(assistant).toContainText('Thanks for your message');
    await expect(page.locator('[data-coach-usage]')).toContainText('Today 1 of');
    await expect(page.locator('[data-conversation]')).toHaveCount(1);
    await shot(page, 'thread-en-desktop');

    // A proposal: nothing happens until it is confirmed; then the task exists.
    await ask(page, 'create task: Buy oat milk');
    const card = page.locator('[data-tool-status="proposed"]');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('Buy oat milk');
    await expect(card.locator('[data-tool-state]')).toContainText('Expires in 1');
    const before = await apiCall(page, 'GET', '/tasks');
    expect(JSON.stringify(before.json)).not.toContain('Buy oat milk');
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'action-card-en-desktop', false);
    await card.getByRole('button', { name: s(t, 'tool', 'confirm') }).dblclick();
    const done = page.locator('[data-tool-status="executed"]');
    await expect(done).toHaveCount(1);
    await expect(done).toContainText(s(t, 'tool', 'status', 'executed'));
    await expect(page.locator('[data-tool-confirm]')).toHaveCount(0);
    // Confirmed once (the double click did not run it twice).
    const after = await apiCall(page, 'GET', '/tasks');
    expect(JSON.stringify(after.json).split('Buy oat milk').length - 1).toBe(1);

    // Reject another proposal: nothing is created.
    await ask(page, 'create task: Never mind this');
    const second = page.locator('[data-tool-status="proposed"]');
    await second.getByRole('button', { name: s(t, 'tool', 'reject') }).click();
    await expect(page.locator('[data-tool-status="rejected"]')).toContainText(
      s(t, 'tool', 'status', 'rejected'),
    );
    const tasks = await apiCall(page, 'GET', '/tasks');
    expect(JSON.stringify(tasks.json)).not.toContain('Never mind this');

    // Rename; focus returns to the trigger when the dialog closes.
    await page.locator('[data-coach-rename]').click();
    const rename = page.getByRole('dialog', { name: s(t, 'rename', 'title') });
    await rename.getByLabel(s(t, 'rename', 'label')).fill('Weekly check-in');
    await rename.getByRole('button', { name: s(t, 'rename', 'save') }).click();
    await expect(rename).toHaveCount(0);
    await expect(page.locator('[data-coach-title]')).toHaveText('Weekly check-in');
    await expect(page.locator('[data-coach-rename]')).toBeFocused();
    await expect(page.locator('[data-conversation]')).toContainText('Weekly check-in');

    // Archive and restore.
    await page.locator('[data-coach-archive="archive"]').click();
    await expect(page.locator('[data-coach-archived]')).toBeVisible();
    await page.locator('[data-coach-archive="restore"]').click();
    await expect(page.locator('[data-coach-archived]')).toHaveCount(0);

    // Open the created task from the card.
    await page.locator('[data-tool-open]').click();
    await expect(page).toHaveURL('/en/tasks');
    await expect(page.getByText('Buy oat milk').first()).toBeVisible();
    await page.goBack();
    await expect(page.locator('[data-coach-title]')).toHaveText('Weekly check-in');

    // Delete (with confirmation).
    await page.locator('[data-coach-delete]').click();
    const del = page.getByRole('dialog', { name: s(t, 'delete', 'title') });
    await del.getByRole('button', { name: s(t, 'delete', 'confirm') }).click();
    await expect(page).toHaveURL('/en/coach');
    await expect(page.locator('[data-conversation]')).toHaveCount(0);
    await expect(page.getByText(s(t, 'list', 'empty'))).toBeVisible();
    // The confirmed task stays.
    expect(JSON.stringify((await apiCall(page, 'GET', '/tasks')).json)).toContain('Buy oat milk');
  });

  test('consent needed before the opt-in; "not available" without an AI provider', async ({
    page,
  }) => {
    const t = ct('en');
    await signUpAndSignIn(page, 'en');
    await page.goto('/en/coach');
    await expect(page.locator('[data-coach-state="consent"]')).toBeVisible();
    await page.getByRole('link', { name: s(t, 'consentNeeded', 'action') }).click();
    await expect(page).toHaveURL('/en/settings/ai');

    // Production defaults to the `none` provider: the settings then say `available: false`.
    await page.route(`${E2E_API_BASE_URL}/ai/settings`, async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await route.fulfill({ response: res, json: { ...body, available: false } });
    });
    await page.goto('/en/coach');
    await expect(page.locator('[data-coach-state="unavailable"]')).toContainText(
      s(t, 'notAvailable', 'title'),
    );
    await expect(page.locator('#coach-message')).toHaveCount(0);
  });
});

test.describe('AI coach screen · fa phone RTL', () => {
  test('Persian, RTL bubbles, Persian preview and digits, 44 px targets at 360 px', async ({
    page,
  }) => {
    const t = ct('fa');
    await signUpAndSignIn(page, 'fa');
    await optIn(page);
    await page.setViewportSize(PHONE);
    await page.goto('/fa/coach');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('[data-coach-state="ready"]')).toBeVisible();
    // On phones the list is its own view.
    await expect(page.locator('[data-coach-list]')).toBeHidden();

    await ask(page, 'کار بساز: خرید نان');
    const card = page.locator('[data-tool-status="proposed"]');
    await expect(card).toContainText('خرید نان');
    await expect(card.getByRole('button', { name: s(t, 'tool', 'confirm') })).toBeVisible();
    await expect(page.locator('[data-coach-usage]')).toContainText('۱');

    // RTL: the user's bubble sits on the left (inline end), the coach's on the right.
    const mine = await page.locator('[data-message-role="user"]').first().boundingBox();
    const coach = await page.locator('[data-message-role="assistant"]').first().boundingBox();
    expect(mine!.x).toBeLessThan(coach!.x);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const small = await page
      .locator('[data-coach-state="ready"]')
      .locator('button:visible, a[href]:visible, textarea:visible')
      .evaluateAll(
        (els, min) =>
          els
            .map((el) => {
              const r = el.getBoundingClientRect();
              return { tag: el.outerHTML.slice(0, 80), h: r.height, w: r.width };
            })
            .filter((r) => r.h < min - 0.5 || r.w < min - 0.5),
        MIN_TARGET,
      );
    expect(small).toEqual([]);
    await shot(page, 'thread-fa-phone-360');

    // Confirm, then the list view on the phone.
    await card.getByRole('button', { name: s(t, 'tool', 'confirm') }).click();
    await expect(page.locator('[data-tool-status="executed"]')).toContainText(
      s(t, 'tool', 'status', 'executed'),
    );
    await page.locator('[data-coach-back]').click();
    await expect(page.locator('[data-coach-list]')).toBeVisible();
    await expect(page.locator('[data-conversation]')).toHaveCount(1);
    await expect(page.locator('#coach-message')).toBeHidden();
  });
});
