import type { Page } from '@playwright/test';
import { directionOf, locales } from './env';
import { expect, messages, openApp, test } from './fixtures';

/**
 * Settings → "Offline and devices" (backlog P8-08, #76): reached from the Settings list, in fa and
 * en, with every section, Persian digits for the numbers in fa, the "Offline data" clear button and
 * a working link to the notification settings; no page overflow at 360 px and ≥ 44 px targets.
 * `OFFLINE_HELP_SHOTS=<dir>` saves screenshots for review.
 */
const SHOTS = process.env.OFFLINE_HELP_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

type Help = Record<string, string>;
const help = (locale: (typeof locales)[number]) =>
  (messages(locale).settings as unknown as { offline: Help }).offline;

const SECTIONS = ['offline', 'sync', 'device', 'notifications', 'reminders', 'browsers'];

for (const locale of locales) {
  test(`${locale}: the help page is linked from Settings and lists every section`, async ({
    page,
  }) => {
    const t = help(locale);
    await openApp(page, `/${locale}/settings`);
    await page.locator('[data-settings-pages]').getByRole('link', { name: t.title }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/settings/offline$`));
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.getByRole('heading', { level: 1, name: t.title })).toBeVisible();
    for (const id of SECTIONS) {
      await expect(
        page.locator(`[data-offline-help-section="${id}"]`).getByRole('heading', { level: 2 }),
      ).toHaveText(t[`${id}Title`]!);
    }
    const limit = page.locator('[data-offline-help-section="sync"] li').nth(3);
    await expect(limit).toContainText(locale === 'fa' ? '۲۰۰' : '200');
    await expect(page.locator('[data-offline-data]')).toBeVisible();
    await shot(page, `offline-help-${locale}`);

    await page.locator('[data-offline-help-notifications]').click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/settings/notifications$`));
  });
}

test('fa at 360 px: no horizontal overflow and links are at least 44 px tall', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openApp(page, '/fa/settings/offline');
  await expect(page.locator('[data-offline-help]')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  for (const link of await page.locator('[data-offline-help] a').all()) {
    const box = await link.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await shot(page, 'offline-help-fa-360');
});
