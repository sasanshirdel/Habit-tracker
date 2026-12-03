import type { Page } from '@playwright/test';
import { E2E_API_ORIGIN, directionOf, locales, viewports } from './env';
import { expect, messages, openApp, test } from './fixtures';

/**
 * The installable PWA (backlog P8-01, ADR-0067) in a real Chromium: the localized manifest, the
 * service worker registering and controlling the page, the offline fallback page per locale, no
 * API response in any cache, the "update available" flow and the Settings install entry.
 *
 * Service workers are blocked for the rest of the suite (playwright.config.ts) and allowed here.
 * `PWA_SHOTS=<dir>` saves screenshots for review.
 */
test.use({ serviceWorkers: 'allow' });

const SHOTS = process.env.PWA_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/**
 * Chromium's console errors while the network is down (failed requests of the open page). One
 * pattern: `test.use` reads a longer array as a `[value, options]` fixture tuple.
 */
const OFFLINE_ERRORS = [/ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/];

interface Pwa {
  shortName: string;
  updateAvailable: string;
  updateReload: string;
  updateLater: string;
  offlineBanner: string;
  install: { button: string; accepted: string; iosSteps: string; unavailable: string };
}
interface Offline {
  heading: string;
  retry: string;
}
const pwa = (locale: (typeof locales)[number]) => messages(locale).pwa as unknown as Pwa;
const offline = (locale: (typeof locales)[number]) =>
  messages(locale).offline as unknown as Offline;

/** Waits until the service worker is active and controls this page (it claims on activate). */
async function controlled(page: Page): Promise<string> {
  return page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
      );
    }
    return navigator.serviceWorker.controller!.scriptURL;
  });
}

test('links the localized manifest, which is valid and installable', async ({ page, request }) => {
  for (const locale of locales) {
    await page.goto(`/${locale}`);
    const href = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(href).toBe(`/${locale}/app.webmanifest`);
    const response = await request.get(href!);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('application/manifest+json');
    const manifest = await response.json();
    expect(manifest).toMatchObject({
      id: '/',
      scope: '/',
      lang: locale,
      dir: directionOf[locale],
      start_url: `/${locale}/overview`,
      display: 'standalone',
      short_name: pwa(locale).shortName,
    });
    for (const icon of manifest.icons as { src: string; type: string }[]) {
      const file = await request.get(icon.src);
      expect(file.status(), icon.src).toBe(200);
      expect(file.headers()['content-type']).toContain(icon.type);
    }
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
      'href',
      '/icons/apple-touch-icon.png',
    );
  }
  const sw = await request.get('/sw.js');
  expect(sw.status()).toBe(200);
  expect(sw.headers()['cache-control']).toMatch(/no-cache/);
  expect(sw.headers()['service-worker-allowed']).toBe('/');
});

test.describe('offline', () => {
  test.use({ expectedConsoleErrors: OFFLINE_ERRORS });

  for (const [locale, viewport] of [
    ['en', viewports.desktop],
    ['fa', { width: 360, height: 740 }],
  ] as const) {
    test(`registers the worker and shows the ${locale} offline page for an app page`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize(viewport);
      await openApp(page, `/${locale}/overview`);
      expect(await controlled(page)).toMatch(/\/sw\.js\?v=[A-Za-z0-9._-]+$/);

      await context.setOffline(true);
      await expect(page.locator('[data-pwa-offline]')).toHaveText(pwa(locale).offlineBanner);
      await shot(page, `offline-banner-${locale}`);
      await page.goto(`/${locale}/habits`);
      const main = page.locator(`[data-offline-page="${locale}"]`);
      await expect(main).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(offline(locale).heading);
      await expect(page).toHaveURL(new RegExp(`/${locale}/habits$`));
      const retry = page.getByRole('link', { name: offline(locale).retry });
      const box = (await retry.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      await shot(page, `offline-page-${locale}-${viewport.width}`);

      await context.setOffline(false);
      await retry.click();
      await expect(page.locator('[data-offline-page]')).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });
  }
});

test('caches build assets and the offline pages only — never an API response', async ({ page }) => {
  await openApp(page, '/en/overview');
  await controlled(page);
  // Pages that read user data through the API, so there was something to (not) cache.
  await openApp(page, '/en/habits');
  await openApp(page, '/en/tasks');
  const cached = await page.evaluate(async () => {
    const entries: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      entries[name] = (await cache.keys()).map((request) => request.url);
    }
    return entries;
  });
  const names = Object.keys(cached);
  expect(names.some((name) => /^habit-shell-/.test(name))).toBe(true);
  const urls = Object.values(cached).flat();
  expect(urls.some((url) => url.endsWith('/en/offline'))).toBe(true);
  expect(urls.some((url) => url.endsWith('/fa/offline'))).toBe(true);
  for (const url of urls) {
    expect(url, url).not.toContain('/api/');
    expect(url.startsWith(E2E_API_ORIGIN), url).toBe(false);
    expect(new URL(url).pathname, url).toMatch(/^\/(_next\/static\/|(en|fa)\/offline$)/);
  }
});

test('offers a waiting update and reloads only when asked', async ({ page }) => {
  await openApp(page, '/en/overview');
  const first = await controlled(page);
  // A new version: the same script under a new version, as a new deploy would serve it.
  await page.evaluate(() =>
    navigator.serviceWorker.register('/sw.js?v=e2e-update', { scope: '/' }),
  );
  const banner = page.locator('[data-pwa-update]');
  await expect(banner).toContainText(pwa('en').updateAvailable);
  await shot(page, 'update-banner-en');

  // Later: the banner goes, the page and the worker stay as they were.
  await banner.getByRole('button', { name: pwa('en').updateLater }).click();
  await expect(banner).toHaveCount(0);
  expect(await page.evaluate(() => navigator.serviceWorker.controller!.scriptURL)).toBe(first);

  // Another new version; this time Reload: the waiting worker takes over and the page reloads.
  await page.evaluate(() =>
    navigator.serviceWorker.register('/sw.js?v=e2e-update-2', { scope: '/' }),
  );
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: pwa('en').updateReload }).click();
  await page.waitForEvent('load');
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? ''))
    .toContain('v=e2e-update-2');
});

test.describe('install entry in Settings', () => {
  for (const locale of locales) {
    test(`${locale}: offers the browser prompt and hides once installed`, async ({ page }) => {
      await page.setViewportSize(locale === 'fa' ? { width: 360, height: 740 } : viewports.desktop);
      await openApp(page, `/${locale}/settings`);
      const card = page.locator('[data-install-app]');
      // Headless Chromium offers no prompt by itself: the pointer to the browser menu.
      await expect(card).toHaveAttribute('data-install-app', 'unavailable');
      await expect(card).toContainText(pwa(locale).install.unavailable);

      // The browser offers installation: the button shows its dialog.
      await page.evaluate(() => {
        const event = new Event('beforeinstallprompt', { cancelable: true });
        Object.assign(event, {
          prompt: async () => {
            (window as unknown as { __prompted: boolean }).__prompted = true;
          },
          userChoice: Promise.resolve({ outcome: 'accepted' }),
        });
        window.dispatchEvent(event);
      });
      const button = card.getByRole('button', { name: pwa(locale).install.button });
      await expect(button).toBeVisible();
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await card.scrollIntoViewIfNeeded();
      await shot(page, `install-entry-${locale}`);
      await button.click();
      await expect(card).toContainText(pwa(locale).install.accepted);
      expect(
        await page.evaluate(() => (window as unknown as { __prompted?: boolean }).__prompted),
      ).toBe(true);

      await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
      await expect(card).toHaveCount(0);
    });
  }

  test('is hidden when the app runs installed (standalone)', async ({ page }) => {
    await page.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query: string) =>
        query === '(display-mode: standalone)'
          ? ({ ...original(query), matches: true, media: query } as MediaQueryList)
          : original(query);
    });
    await openApp(page, '/en/settings');
    await expect(page.locator('[data-settings-pages]')).toBeVisible();
    await expect(page.locator('[data-install-app]')).toHaveCount(0);
  });

  test('shows the Add to Home Screen steps on iPhone', async ({ browser }) => {
    const context = await browser.newContext({
      storageState: (test.info().project.use as { storageState: string }).storageState,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await openApp(page, '/fa/settings');
    const card = page.locator('[data-install-app]');
    await expect(card).toHaveAttribute('data-install-app', 'ios');
    await expect(card).toContainText(pwa('fa').install.iosSteps);
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'install-ios-fa');
    await context.close();
  });
});
