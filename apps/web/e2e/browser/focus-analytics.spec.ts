import type { Page } from '@playwright/test';
import type { FocusAnalyticsReport, FocusState } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Focus analytics in a real browser against the real API (backlog P5-02, ADR-0050): focus blocks
 * seeded through the timer API (one finished, its automatic break skipped, one abandoned), then
 * `/{locale}/focus?view=analytics` shows exactly the server's numbers; switching the range asks
 * the server again; Persian RTL with Persian digits and mirrored charts; the phone at 360 px
 * (no sideways scroll, 44 px targets); the empty state.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type AnalyticsMessages = {
  heading: string;
  range: Record<string, string>;
  kpi: Record<string, string>;
  empty: Record<string, string>;
};
const views = (locale: Locale) =>
  (messages(locale).focus as unknown as { views: Record<string, string> }).views;
const text = (locale: Locale) =>
  (messages(locale).focus as unknown as { analytics: AnalyticsMessages }).analytics;

const SHOTS = process.env.FOCUS_ANALYTICS_SHOTS;
const MIN_TARGET = 44;

/** Calls the API as the signed-in user (CSRF token on writes); answers the JSON body. */
async function api<T>(page: Page, method: 'GET' | 'POST', path: string, body?: unknown) {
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

/** One finished focus block (its automatic break skipped) and one abandoned. */
async function seed(page: Page): Promise<void> {
  const started = await api<FocusState>(page, 'POST', '/focus/sessions', { plannedMinutes: 5 });
  await page.waitForTimeout(1_500);
  const done = await api<FocusState>(
    page,
    'POST',
    `/focus/sessions/${started.active!.id}/complete`,
    {},
  );
  if (done.active) await api(page, 'POST', `/focus/sessions/${done.active.id}/complete`, {});
  const second = await api<FocusState>(page, 'POST', '/focus/sessions', { plannedMinutes: 5 });
  await api(page, 'POST', `/focus/sessions/${second.active!.id}/abandon`, {});
}

const kpi = (page: Page, name: string) => page.locator(`[data-kpi="${name}"]`);

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control in `scope` is at least 44×44 px. */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  const small = await page.evaluate(
    ({ min, scope }) => {
      const out: string[] = [];
      for (const root of document.querySelectorAll(scope)) {
        for (const el of root.querySelectorAll<HTMLElement>('button, a[href], input, summary')) {
          const box = el.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) continue;
          if (box.width < min - 0.5 || box.height < min - 0.5) {
            out.push(
              `${el.textContent?.trim() || el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
            );
          }
        }
      }
      return out;
    },
    { min: MIN_TARGET, scope },
  );
  expect(small, 'controls smaller than 44×44 px').toEqual([]);
}

/** Screenshot with the fixed bottom bar hidden (through the CSSOM: CSP) and no toast. */
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const bar = page.locator('[data-nav="bottom"]');
  const hasBar = (await bar.count()) > 0;
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
}

/** The tiles show exactly the server's report. */
async function expectReport(page: Page, report: FocusAnalyticsReport): Promise<void> {
  await expect(kpi(page, 'focus')).toHaveAttribute('data-value', String(report.focusSeconds));
  await expect(kpi(page, 'blocks')).toHaveAttribute('data-value', String(report.completedBlocks));
  await expect(kpi(page, 'completion')).toHaveAttribute(
    'data-value',
    String(report.completionPercent ?? ''),
  );
  await expect(kpi(page, 'planned')).toHaveAttribute('data-value', String(report.completedSeconds));
  await expect(page.locator('[data-analytics-chart="daily"] [data-bar]')).toHaveCount(
    report.dayCount,
  );
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: analytics match the server, switch range${locale === 'fa' ? ', RTL and the phone at 360 px' : ''}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewports.desktop);
    const t = text(locale);
    await signUpAndSignIn(page, locale);
    await page.goto(`/${locale}/focus`);
    await seed(page);

    await page.getByRole('link', { name: views(locale).analytics }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/focus\\?view=analytics$`));
    await expect(page.getByRole('heading', { name: t.heading })).toBeVisible();
    const week = await api<FocusAnalyticsReport>(page, 'GET', '/focus/analytics?range=7d');
    expect(week.completedBlocks).toBe(1);
    expect(week.abandonedBlocks).toBe(1);
    expect(week.completionPercent).toBe(50);
    expect(week.plannedSeconds).toBe(600);
    await expectReport(page, week);
    await expect(kpi(page, 'completion')).toContainText(locale === 'fa' ? '۵۰' : '50%');

    const days = page.locator('[data-analytics-chart="daily"] [data-bar]');
    // Time runs in the reading direction: today is drawn last in LTR, first in RTL.
    await expect(locale === 'fa' ? days.first() : days.last()).toHaveAttribute('data-bar', week.to);
    if (locale === 'fa') {
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf.fa);
      const tiles = await page.locator('[data-analytics-kpis]').innerText();
      expect(tiles).not.toMatch(/[0-9]/);
    }
    await shot(page, `analytics-${locale}-desktop`);

    await page.getByRole('button', { name: t.range['30d'] }).click();
    await expect(page.locator('[data-focus-analytics]')).toHaveAttribute('data-range', '30d');
    const month = await api<FocusAnalyticsReport>(page, 'GET', '/focus/analytics?range=30d');
    await expectReport(page, month);
    expect(month.focusSeconds).toBe(week.focusSeconds);

    // The table alternative opens and lists the days.
    await page.locator('[data-analytics-chart="daily"] summary').click();
    await expect(page.locator('[data-analytics-table="daily"] tbody tr')).toHaveCount(30);

    if (locale === 'fa') {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.getByRole('button', { name: t.range['7d'] }).click();
      await expectReport(page, week);
      await expectNoPageOverflow(page);
      await expectTouchTargets(page, '[data-focus-views], [data-analytics-ranges]');
      await shot(page, 'analytics-fa-phone-360');
    }
  });
}

test('/en: a new user sees the empty state', async ({ page }) => {
  await page.setViewportSize(viewports.desktop);
  const t = text('en');
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/focus?view=analytics');
  await expect(page.getByRole('heading', { name: t.empty.title })).toBeVisible();
  await expect(page.locator('[data-kpi]')).toHaveCount(0);
  await shot(page, 'analytics-en-empty');
  await page.getByRole('link', { name: t.empty.action }).click();
  await expect(page).toHaveURL(/\/en\/focus$/);
  await expect(page.locator('[data-focus-timer]')).toBeVisible();
});
