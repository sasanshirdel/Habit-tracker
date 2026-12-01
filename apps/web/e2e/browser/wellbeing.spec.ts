import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Wellbeing check-ins in a real browser against the real API (backlog P5-05, ADR-0053): off by
 * default (no prompt on the journal, the page only explains how to turn it on, the API answers
 * 403), the explicit opt-in through the consent dialog, a check-in with text-labelled scales, the
 * daily chart, the journal prompt, delete all, and turning it off. Persian: RTL page, Persian
 * labels, 44 px targets and no sideways scrolling on a 360 px phone.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[13]/],
});

type Tree = { [key: string]: string | Tree };
const wb = (locale: Locale) => messages(locale).wellbeing as unknown as Tree;
const st = (locale: Locale) =>
  (messages(locale).settings as unknown as Tree).wellbeing as unknown as Tree;
const s = (tree: Tree, ...path: string[]) =>
  path.reduce<string | Tree>((node, key) => (node as Tree)[key]!, tree) as string;

const SHOTS = process.env.WELLBEING_SHOTS;
const MIN_TARGET = 44;
const PHONE = { width: 360, height: 780 };

/** Screenshot with no toast; fixed bars and the capture button hidden (CSSOM, CSP) when asked. */
async function shot(
  page: Page,
  name: string,
  options: { fullPage?: boolean; hideFixed?: boolean } = {},
) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = options.hideFixed === true && (await fixed.count()) > 0;
  if (hide) {
    await fixed.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
    );
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => window.scrollY === 0);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: options.fullPage ?? true });
  if (hide) {
    await fixed.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
    );
  }
}

async function apiStatus(page: Page, path: string): Promise<number> {
  return page.evaluate(
    async ({ api, path }) => (await fetch(`${api}${path}`, { credentials: 'include' })).status,
    { api: E2E_API_BASE_URL, path },
  );
}

/** Opts in from Settings → Wellbeing through the consent dialog. */
async function optIn(page: Page, locale: Locale, screenshot?: string) {
  const t = st(locale);
  await page.goto(`/${locale}/settings/wellbeing`);
  await expect(page.getByText(s(t, 'statusOff'))).toBeVisible();
  await page.getByRole('button', { name: s(t, 'turnOn') }).click();
  const dialog = page.getByRole('dialog', { name: s(t, 'consent', 'title') });
  await expect(dialog).toBeVisible();
  const confirm = dialog.getByRole('button', { name: s(t, 'consent', 'confirm') });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox', { name: s(t, 'consent', 'agree') }).check();
  await expect(confirm).toBeEnabled();
  if (screenshot) await shot(page, screenshot, { fullPage: false });
  await confirm.click();
  await expect(page.getByText(s(t, 'statusOn'))).toBeVisible();
  await expect(page.locator('[data-consented-at]')).toBeVisible();
}

async function checkIn(page: Page, locale: Locale, values: Record<string, number>, note = '') {
  const t = wb(locale);
  const form = page.locator('[data-wellbeing-check-in]');
  for (const [metric, level] of Object.entries(values)) {
    await form.locator(`[data-scale="${metric}"]`).locator(`[data-level="${level}"]`).click();
    await expect(form.locator(`[data-scale="${metric}"] [data-level="${level}"]`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  }
  if (note) await form.getByLabel(s(t, 'checkIn', 'note')).fill(note);
  await form.getByRole('button', { name: s(t, 'checkIn', 'save') }).click();
  // A previous check-in's toast may still be showing: look at the newest.
  await expect(
    page
      .locator('[data-slot="toast"]')
      .filter({ hasText: s(t, 'checkIn', 'saved') })
      .last(),
  ).toBeVisible();
}

test.describe('wellbeing · en desktop', () => {
  test('off by default; opt in, check in, view, delete all, turn off', async ({ page }) => {
    const t = wb('en');
    const ts = st('en');
    await signUpAndSignIn(page, 'en');

    // Off by default: no journal prompt, the page explains, the API refuses.
    await page.goto('/en/journal');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('[data-wellbeing-prompt]')).toHaveCount(0);
    await page.goto('/en/wellbeing');
    await expect(page.locator('[data-wellbeing-off]')).toBeVisible();
    expect(await apiStatus(page, '/wellbeing/records')).toBe(403);
    await page.getByRole('link', { name: s(t, 'off', 'action') }).click();
    await expect(page).toHaveURL('/en/settings/wellbeing');

    await optIn(page, 'en', 'consent-en-desktop');
    await page.getByRole('link', { name: s(ts, 'open') }).click();
    await expect(page).toHaveURL('/en/wellbeing');

    // A check-in needs one metric; the scales carry words, not colour alone.
    const form = page.locator('[data-wellbeing-check-in]');
    await form.getByRole('button', { name: s(t, 'checkIn', 'save') }).click();
    await expect(form.getByText(s(t, 'checkIn', 'needOne'))).toBeVisible();
    await expect(
      form.getByRole('button', { name: `4 ${s(t, 'levels', 'mood', '4')}` }),
    ).toBeVisible();
    await checkIn(page, 'en', { mood: 4, energy: 3, stress: 2 }, 'Slept well, busy afternoon');
    await checkIn(page, 'en', { mood: 2 });
    const records = page.locator('[data-wellbeing-record]');
    await expect(records).toHaveCount(2);
    await expect(records.filter({ hasText: 'Mood: 4 of 5 (Good)' })).toContainText(
      'Slept well, busy afternoon',
    );
    await expect(page.locator('[data-wellbeing-summary-days="1"]')).toBeVisible();
    await expect(page.locator('[data-series="mood"]')).toHaveAttribute('data-points', '1');
    await page.locator('[data-range="30"]').click();
    await expect(page.locator('[data-wellbeing-chart="30"]')).toBeVisible();
    await shot(page, 'page-en-desktop', { hideFixed: true });

    // The journal shows the check-in prompt once on.
    await page.goto('/en/journal');
    await expect(page.locator('[data-wellbeing-prompt]')).toBeVisible();
    await page.locator('[data-wellbeing-prompt]').getByRole('link').click();
    await expect(page).toHaveURL('/en/wellbeing');

    // Delete one, then everything.
    await records
      .first()
      .getByRole('button', { name: /Delete the check-in of/ })
      .click();
    await page
      .getByRole('dialog', { name: s(t, 'confirmDelete', 'title') })
      .getByRole('button', { name: s(t, 'confirmDelete', 'confirm') })
      .click();
    await expect(records).toHaveCount(1);
    await page.locator('[data-wellbeing-delete-all]').click();
    await page
      .getByRole('dialog', { name: s(t, 'confirmDeleteAll', 'title') })
      .getByRole('button', { name: s(t, 'confirmDeleteAll', 'confirm') })
      .click();
    await expect(page.locator('[data-wellbeing-recent-empty]')).toBeVisible();

    // Turn off (keeping nothing to keep): the page and API close again.
    await page.goto('/en/settings/wellbeing');
    await page.getByRole('button', { name: s(ts, 'turnOff') }).click();
    await page
      .getByRole('dialog', { name: s(ts, 'off', 'title') })
      .getByRole('button', { name: s(ts, 'off', 'confirm') })
      .click();
    await expect(page.getByText(s(ts, 'statusOff'))).toBeVisible();
    await page.goto('/en/wellbeing');
    await expect(page.locator('[data-wellbeing-off]')).toBeVisible();
    expect(await apiStatus(page, '/wellbeing/summary')).toBe(403);
  });
});

test.describe('wellbeing · fa RTL', () => {
  test('Persian labels, RTL, phone 360 px without sideways scrolling', async ({ page }) => {
    const t = wb('fa');
    await signUpAndSignIn(page, 'fa');
    await optIn(page, 'fa');
    await page.goto('/fa/wellbeing');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(
      page.locator('[data-scale="energy"]').getByRole('button', {
        name: `۵ ${s(t, 'levels', 'energy', '5')}`,
      }),
    ).toBeVisible();
    await checkIn(page, 'fa', { mood: 5, stress: 1 }, 'روز آرامی بود');
    const record = page.locator('[data-wellbeing-record]');
    await expect(record).toHaveCount(1);
    await expect(record).toContainText(s(t, 'levels', 'mood', '5'));
    await expect(record).toContainText('روز آرامی بود');
    await shot(page, 'page-fa-desktop', { hideFixed: true });

    await page.setViewportSize(PHONE);
    await page.goto('/fa/wellbeing');
    await expect(page.locator('[data-wellbeing-view]')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
    const small = await page.evaluate((min) => {
      const out: string[] = [];
      for (const el of document
        .querySelector('[data-wellbeing-view]')!
        .querySelectorAll<HTMLElement>('button, a[href], textarea')) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        if (box.width < min - 0.5 || box.height < min - 0.5) {
          out.push(`${el.textContent?.trim() ?? el.tagName}: ${box.width}×${box.height}`);
        }
      }
      return out;
    }, MIN_TARGET);
    expect(small, 'controls smaller than 44×44 px').toEqual([]);
    await shot(page, 'phone-fa-360', { hideFixed: true });
  });
});
