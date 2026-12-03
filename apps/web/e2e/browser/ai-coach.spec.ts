import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Settings → AI coach in a real browser against the real API (backlog P7-03, ADR-0063): off by
 * default, the explicit opt-in through the consent dialog, the per-source toggles and "what the
 * coach sees" following them (journal only once enabled), the usage meter. The suite's API runs
 * the offline `fake` provider (P7-05), so nothing is ever sent to a model; the preview is built by
 * the API without one. Persian: RTL, Persian digits, 44 px targets, no sideways scrolling at 360 px.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[13]/],
});

type Tree = { [key: string]: string | Tree };
const st = (locale: Locale) => (messages(locale).settings as unknown as Tree).ai as unknown as Tree;
const s = (tree: Tree, ...path: string[]) =>
  path.reduce<string | Tree>((node, key) => (node as Tree)[key]!, tree) as string;

const SHOTS = process.env.AI_COACH_SHOTS;
const MIN_TARGET = 44;
const PHONE = { width: 360, height: 780 };
const JOURNAL_TEXT = 'Felt calm after the evening walk';

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  // Fixed bars would float over the middle of a full-page shot: hide them (CSSOM; CSP-safe).
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
  );
}

/** POSTs to the API from the page with the session's CSRF token (test data setup). */
async function apiPost(page: Page, path: string, body: unknown): Promise<number> {
  return page.evaluate(
    async ({ api, path, body }) => {
      const session = (await (
        await fetch(`${api}/auth/session`, { credentials: 'include' })
      ).json()) as {
        csrfToken: string;
      };
      const res = await fetch(`${api}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify(body),
      });
      return res.status;
    },
    { api: E2E_API_BASE_URL, path, body },
  );
}

async function optIn(page: Page, locale: Locale) {
  const t = st(locale);
  await page.goto(`/${locale}/settings/ai`);
  await expect(page.getByText(s(t, 'statusOff'))).toBeVisible();
  await page.getByRole('button', { name: s(t, 'turnOn') }).click();
  const dialog = page.getByRole('dialog', { name: s(t, 'consent', 'title') });
  await expect(dialog).toBeVisible();
  const confirm = dialog.getByRole('button', { name: s(t, 'consent', 'confirm') });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox', { name: s(t, 'consent', 'agree') }).check();
  await confirm.click();
  await expect(page.getByText(s(t, 'statusOn'))).toBeVisible();
  await expect(page.locator('[data-consented-at]')).toBeVisible();
}

/** Sets a source toggle and waits for the save. */
async function setSource(page: Page, source: string, on: boolean) {
  const box = page.locator(`[data-ai-source="${source}"]`);
  const saved = page.waitForResponse(
    (r) => r.url() === `${E2E_API_BASE_URL}/ai/settings` && r.request().method() === 'PUT',
  );
  if (on) await box.check();
  else await box.uncheck();
  expect((await saved).status()).toBe(200);
  await expect(box).toBeChecked({ checked: on });
}

test.describe('AI coach settings · en desktop', () => {
  test('off by default; opt in, toggle sources, the preview follows the toggles', async ({
    page,
  }) => {
    const t = st('en');
    await signUpAndSignIn(page, 'en');
    const today = await apiToday(page);
    expect(await apiPost(page, '/tasks', { title: 'Book the dentist' })).toBe(201);
    expect(await apiPost(page, '/journal/entries', { entryDate: today, body: JOURNAL_TEXT })).toBe(
      201,
    );

    // Listed in Settings.
    await page.goto('/en/settings');
    await page.getByRole('link', { name: new RegExp(s(t, 'title')) }).click();
    await expect(page).toHaveURL('/en/settings/ai');

    // Off by default, with journal and mood unticked.
    await expect(page.locator('[data-ai-settings="off"]')).toBeVisible();
    await expect(page.locator('[data-ai-source="journal"]')).not.toBeChecked();
    await expect(page.locator('[data-ai-source="mood"]')).not.toBeChecked();
    await expect(page.locator('[data-ai-source="habits"]')).toBeChecked();
    await expect(page.locator('[data-ai-unavailable]')).toHaveCount(0); // `fake` provider in e2e

    await optIn(page, 'en');
    await expect(page.locator('[data-ai-usage-period="today"]')).toContainText('Today: 0 of');

    // The preview: tasks yes, journal no.
    await page.locator('[data-ai-preview-toggle]').click();
    const preview = page.locator('[data-ai-preview-loaded]');
    await expect(preview).toBeVisible();
    await expect(preview.locator('[data-ai-preview-source="tasksGoals"]')).toContainText(
      'Book the dentist',
    );
    await expect(preview.locator('[data-ai-preview-source="journal"]')).toHaveCount(0);
    await expect(preview).not.toContainText(JOURNAL_TEXT);

    // Journal on → included; tasks off → gone.
    await setSource(page, 'journal', true);
    await expect(preview.locator('[data-ai-preview-source="journal"]')).toContainText(JOURNAL_TEXT);
    await setSource(page, 'tasksGoals', false);
    await expect(preview.locator('[data-ai-preview-source="tasksGoals"]')).toHaveCount(0);
    await expect(preview).not.toContainText('Book the dentist');
    await shot(page, 'settings-en-desktop');

    // Everything off → nothing is shared.
    for (const source of ['habits', 'focus', 'insights', 'journal']) {
      await setSource(page, source, false);
    }
    await expect(page.locator('[data-ai-preview-empty]')).toBeVisible();

    // Turn off: the settings say so again.
    await page.getByRole('button', { name: s(t, 'turnOff') }).click();
    await page
      .getByRole('dialog', { name: s(t, 'off', 'title') })
      .getByRole('button', { name: s(t, 'off', 'confirm') })
      .click();
    await expect(page.getByText(s(t, 'statusOff'))).toBeVisible();
  });
});

test.describe('AI coach settings · fa RTL', () => {
  test('Persian, RTL, Persian digits, 44 px targets, phone 360 px', async ({ page }) => {
    const t = st('fa');
    await signUpAndSignIn(page, 'fa');
    await page.setViewportSize(PHONE);
    await optIn(page, 'fa');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('[data-ai-usage-period="today"]')).toContainText('۰');
    await page.locator('[data-ai-preview-toggle]').click();
    await expect(page.locator('[data-ai-preview-loaded]')).toBeVisible();
    await expect(page.getByRole('heading', { name: s(t, 'preview', 'title') })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const small = await page
      .locator('[data-ai-settings]')
      .locator('button:visible, input[type="checkbox"]:visible, a[href]:visible')
      .evaluateAll(
        (els, min) =>
          els
            .map((el) => {
              const target = el.closest('label') ?? el;
              const r = target.getBoundingClientRect();
              return { tag: el.outerHTML.slice(0, 80), h: r.height, w: r.width };
            })
            .filter((r) => r.h < min - 0.5 || r.w < min - 0.5),
        MIN_TARGET,
      );
    expect(small).toEqual([]);
    await shot(page, 'settings-fa-phone-360');
  });
});
