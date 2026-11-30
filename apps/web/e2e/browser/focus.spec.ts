import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * The focus timer in a real browser against the real API (backlog P5-01, ADR-0049): start a
 * block, pause and resume (paused time is not recorded), reload (the running block comes back
 * from the server), finish into the automatic break, skip it; a 1-minute break that runs out while
 * the tab is hidden and its timers are frozen (`page.clock`) is recorded at its natural end with
 * exactly its planned length; the distraction-free view (Escape leaves it); Persian RTL with
 * Persian digits and the phone at 360 px.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type FocusMessages = {
  phase: Record<string, string>;
  actions: Record<string, string>;
  distractionFree: Record<string, string>;
};
const focus = (locale: Locale) => messages(locale).focus as unknown as FocusMessages;

const SHOTS = process.env.FOCUS_SHOTS;
const MIN_TARGET = 44;

interface Segment {
  id: string;
  kind: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  plannedMinutes: number;
  actualSeconds: number | null;
  pausedMs: number;
  interruptions: number;
}

/** Calls the API as the signed-in user (CSRF token on writes); answers the JSON body. */
async function api<T>(page: Page, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
  const { status, json } = await page.evaluate(
    async ({ base, method, path, body }) => {
      const headers: Record<string, string> = {};
      if (method !== 'GET') {
        const session = await fetch(`${base}/auth/session`, { credentials: 'include' });
        headers['x-csrf-token'] = ((await session.json()) as { csrfToken: string }).csrfToken;
        headers['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${path}`, {
        method,
        credentials: 'include',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as unknown };
    },
    { base: E2E_API_BASE_URL, method, path, body },
  );
  expect(status, `${method} ${path}`).toBeLessThan(300);
  return json as T;
}

const history = async (page: Page, kind: string) =>
  (await api<{ items: Segment[] }>(page, 'GET', `/focus/sessions?kind=${kind}`)).items;

/** Pretends the tab went to the background (or came back) as far as the page can tell. */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control in `scope` is at least 44×44 px. */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              for (const el of root.querySelectorAll<HTMLElement>('button, a[href], select')) {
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

/** Screenshot of the page (or one element) with the fixed bottom bar hidden and no toast. */
async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const bar = page.locator('[data-nav="bottom"]');
  const hasBar = (await bar.count()) > 0;
  // Through the CSSOM: the screenshot `style` option injects a <style> the CSP blocks.
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
  if (selector) await page.locator(selector).screenshot({ path: `${SHOTS}/${name}.png` });
  else await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
}

const remaining = (page: Page) => page.locator('[data-focus-timer] [data-focus-remaining]');
const phase = (page: Page) => page.locator('[data-focus-timer]');

test('/en: start, pause/resume, reload, finish into the break, skip it — recorded from server time', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const t = focus('en');
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/focus');
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'idle');
  await expect(remaining(page)).toHaveText('25:00');

  await page.getByRole('button', { name: t.actions.start!, exact: true }).click();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'focus');
  await expect(page).toHaveTitle(/^2[45]:\d\d · Focus$/);
  await expect(page.locator('[data-focus-announcer]')).toHaveText('Focus block started.');
  await shot(page, 'timer-en-desktop');

  // Pause for ~3 s: the paused time is not recorded as focus.
  await page.getByRole('button', { name: t.actions.pause!, exact: true }).click();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'paused');
  const frozen = await remaining(page).textContent();
  await page.waitForTimeout(3_000);
  await expect(remaining(page)).toHaveText(frozen!);
  await page.getByRole('button', { name: t.actions.resume!, exact: true }).click();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'focus');

  // Reload: the running block comes back from the server.
  await page.reload();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'focus');
  await expect(remaining(page)).toHaveText(/^2[45]:\d\d$/);
  await expect(page.getByRole('button', { name: t.actions.pause!, exact: true })).toBeVisible();

  // Finish: recorded from server timestamps; the automatic short break starts.
  await page.getByRole('button', { name: t.actions.finish!, exact: true }).click();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'short_break');
  await expect(remaining(page)).toHaveText(/^[45]:\d\d$/);
  const [block] = await history(page, 'focus');
  expect(block).toMatchObject({ status: 'completed', interruptions: 1, plannedMinutes: 25 });
  expect(block!.pausedMs).toBeGreaterThanOrEqual(2_500);
  const wall = (Date.parse(block!.endedAt!) - Date.parse(block!.startedAt)) / 1000;
  expect(block!.actualSeconds!).toBeLessThanOrEqual(wall - 2);
  expect(block!.actualSeconds! + Math.floor(block!.pausedMs / 1000)).toBeGreaterThanOrEqual(
    Math.floor(wall) - 1,
  );

  // Skip the break: back to ready, the history lists the block.
  await page.getByRole('button', { name: t.actions.skipBreak!, exact: true }).click();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'idle');
  await expect(page.locator('[data-focus-history-item="completed"]')).toHaveCount(1);
  await expect(page.locator('[data-focus-today]')).toContainText('1 focus block');
  await shot(page, 'history-en', '[data-focus-history]');
});

test('/en: a break that runs out while the tab sleeps is recorded at its natural end', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize(viewports.desktop);
  await page.clock.install();
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/focus');
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'idle');
  // A 1-minute short break (the shortest segment there is), started from the timer's own state.
  await api(page, 'POST', '/focus/sessions', { kind: 'short_break', plannedMinutes: 1 });
  await page.reload();
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'short_break');

  // The tab goes to the background and its timers stop (as a sleeping tab's do).
  await setHidden(page, true);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const shownWhileAsleep = await remaining(page).textContent();
  // A real minute passes for the server.
  await page.waitForTimeout(63_000);
  await expect(remaining(page)).toHaveText(shownWhileAsleep!);

  // The tab wakes up: the page's clock catches up and the view is drawn from the timestamps.
  await page.clock.fastForward(63_000);
  await page.clock.resume();
  await setHidden(page, false);
  await expect(phase(page)).toHaveAttribute('data-focus-phase', 'idle', { timeout: 15_000 });
  const [brk] = await history(page, 'short_break');
  expect(brk).toMatchObject({ status: 'completed', plannedMinutes: 1, actualSeconds: 60 });
  expect(Date.parse(brk!.endedAt!) - Date.parse(brk!.startedAt)).toBe(60_000);
});

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: distraction-free view, RTL and the phone at 360 px`, async ({ page }) => {
    test.setTimeout(90_000);
    const t = focus(locale);
    await signUpAndSignIn(page, locale);
    await page.setViewportSize(locale === 'fa' ? { width: 360, height: 740 } : viewports.desktop);
    await page.goto(`/${locale}/focus`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(remaining(page)).toHaveText(locale === 'fa' ? '۲۵:۰۰' : '25:00');
    if (locale === 'fa') {
      await expectNoPageOverflow(page);
      await expectTouchTargets(page, '[data-focus]');
      await shot(page, 'phone-360-fa');
    }
    await page.getByRole('button', { name: t.actions.start!, exact: true }).click();
    await expect(phase(page)).toHaveAttribute('data-focus-phase', 'focus');
    if (locale === 'fa') {
      await expect(remaining(page)).toHaveText(/^[۰-۹]{2}:[۰-۹]{2}$/);
      await expectTouchTargets(page, '[data-focus]');
    }

    await page.getByRole('button', { name: t.distractionFree.enter!, exact: true }).click();
    const overlay = page.getByRole('dialog', { name: t.distractionFree.label! });
    await expect(overlay).toBeVisible();
    await expect(overlay.locator('[data-focus-remaining]')).toBeVisible();
    // The navigation is covered: the overlay fills the viewport.
    const box = await overlay.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box!.width).toBeGreaterThanOrEqual(viewport.width - 1);
    expect(box!.height).toBeGreaterThanOrEqual(viewport.height - 1);
    await expect(page.locator('[data-focus-exit-distraction-free]')).toBeFocused();
    if (locale === 'en') await shot(page, 'distraction-free-en');
    else await shot(page, 'timer-fa-rtl-distraction-free');
    await page.keyboard.press('Escape');
    await expect(overlay).toHaveCount(0);
    if (locale === 'fa') {
      await page.setViewportSize(viewports.desktop);
      await shot(page, 'timer-fa-rtl');
    }
    await page.getByRole('button', { name: t.actions.abandon!, exact: true }).click();
    await expect(phase(page)).toHaveAttribute('data-focus-phase', 'idle');
  });
}
