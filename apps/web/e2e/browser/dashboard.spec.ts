import type { Page } from '@playwright/test';
import type { AnalyticsMetricsResponse } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The performance dashboard in a real browser against the real API (backlog P6-02, ADR-0056):
 * a new account sees an empty state with a link in every section; an account with a habit
 * (checked off on several days), a goal and a task done on time sees the server's own registry values
 * in the tiles, the trend, the heatmap and the weekday comparison, each with its table; the
 * custom range and the trend granularity ask the server again; Persian RTL with Persian digits;
 * the phone at 360 px (no sideways scroll, 44 px targets).
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type DashboardMessages = {
  showTable: string;
  period: Record<string, string>;
  definitions: Record<string, string>;
  habits: Record<string, string>;
  goals: Record<string, string>;
  tasks: Record<string, string>;
  focus: Record<string, string>;
  trend: Record<string, string>;
};
const text = (locale: Locale) =>
  (messages(locale).analytics as unknown as { dashboard: DashboardMessages }).dashboard;

const SHOTS = process.env.DASHBOARD_SHOTS;
const MIN_TARGET = 44;

async function api<T>(page: Page, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) {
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

/** A daily habit started 20 days ago, done on 5 of the last days; a goal; a task done on time. */
async function seed(page: Page, locale: Locale): Promise<string> {
  const today = await apiToday(page);
  const { habit } = await api<{ habit: { id: string } }>(page, 'POST', '/habits', {
    name: locale === 'en' ? 'Read 10 pages' : 'خواندن ۱۰ صفحه',
    type: 'binary',
    schedule: { kind: 'daily' },
    startsOn: addDays(today, -20),
  });
  for (const back of [0, 1, 2, 4, 9]) {
    await api(page, 'POST', `/habits/${habit.id}/check-ins`, {
      operationId: crypto.randomUUID(),
      localDate: addDays(today, -back),
      action: 'set',
      value: 1,
    });
  }
  await api(page, 'POST', '/goals', {
    title: locale === 'en' ? 'Run a 10K' : 'دویدن ۱۰ کیلومتر',
    type: 'health',
    targetValue: 10,
    targetUnit: 'km',
    startDate: addDays(today, -10),
    targetDate: addDays(today, 30),
    status: 'in_progress',
  });
  const task = await api<{ id: string; version: number }>(page, 'POST', '/tasks', {
    title: locale === 'en' ? 'Renew the passport' : 'تمدید گذرنامه',
    dueDate: today,
  });
  await api(page, 'PATCH', `/tasks/${task.id}`, {
    status: 'completed',
    expectedVersion: task.version,
  });
  return today;
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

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

const tile = (page: Page, metric: string) => page.locator(`[data-metric="${metric}"]`);

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: a new account sees an empty state with a link in every section`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const t = text(locale);
    await page.setViewportSize(locale === 'fa' ? { width: 360, height: 780 } : viewports.desktop);
    await signUpAndSignIn(page, locale);
    await page.goto(`/${locale}/overview`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.locator('[data-dashboard-empty]')).toHaveCount(4);
    for (const [section, href] of [
      ['habits', 'habits'],
      ['goals', 'goals'],
      ['tasks', 'tasks'],
      ['focus', 'focus'],
    ] as const) {
      const empty = page.locator(`[data-dashboard-empty="${section}"]`);
      await expect(empty.getByRole('heading', { name: t[section].emptyTitle })).toBeVisible();
      await expect(empty.getByRole('link', { name: t[section].emptyAction })).toHaveAttribute(
        'href',
        `/${locale}/${href}`,
      );
    }
    await expect(page.locator('[data-dashboard-chart]')).toHaveCount(0);
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-dashboard]');
    await shot(page, `empty-${locale}${locale === 'fa' ? '-phone-360' : '-desktop'}`);
    await page
      .locator('[data-dashboard-empty="habits"]')
      .getByRole('link', { name: t.habits.emptyAction })
      .click();
    await expect(page).toHaveURL(`/${locale}/habits`);
  });

  test(`/${locale}: the dashboard shows the server's values${locale === 'fa' ? ' in RTL on a 360 px phone' : ''}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const t = text(locale);
    await page.setViewportSize(viewports.desktop);
    await signUpAndSignIn(page, locale);
    const today = await seed(page, locale);
    if (locale === 'fa') await page.setViewportSize({ width: 360, height: 780 });

    const summary = page.waitForResponse(
      (r) =>
        r.url().startsWith(`${E2E_API_BASE_URL}/analytics/metrics?period=week&from=${today}`) &&
        r.status() === 200,
    );
    await page.goto(`/${locale}/overview`);
    const server = (await (await summary).json()) as AnalyticsMetricsResponse;
    const value = (id: string) => server.metrics.find((m) => m.id === id)!.periods[0]!.value;

    await expect(tile(page, 'habits.active')).toHaveAttribute('data-value', '1');
    await expect(tile(page, 'habits.completion_rate')).toHaveAttribute(
      'data-value',
      String(value('habits.completion_rate') ?? ''),
    );
    await expect(tile(page, 'goals.active')).toHaveAttribute(
      'data-value',
      String(value('goals.active')),
    );
    await expect(tile(page, 'tasks.completed')).toHaveAttribute(
      'data-value',
      String(value('tasks.completed')),
    );
    expect(value('tasks.completed')).toBe(1);
    await expect(tile(page, 'tasks.on_time_rate')).toHaveAttribute('data-value', '1');
    await expect(page.locator('[data-dashboard-empty="focus"]')).toBeVisible();
    const streak = (value('habits.current_streak') as { day: number }).day;
    expect(streak).toBe(3);
    await expect(tile(page, 'habits.current_streak')).toHaveAttribute('data-value', '3');
    if (locale === 'fa') {
      await expect(tile(page, 'habits.current_streak')).toContainText('۳ روز');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    }

    // Charts: the trend (12 weeks), the heatmap cell for today, seven weekday rows.
    const trend = page.locator('[data-dashboard-chart="trend"]');
    await expect(trend.locator('[data-trend-bar]')).toHaveCount(12);
    const heat = page.locator('[data-dashboard-chart="heatmap"]');
    await expect(heat.locator(`[data-heat-date="${today}"]`)).toHaveAttribute('data-count', '1');
    await expect(page.locator('[data-dashboard-chart="weekday"] [data-weekday]')).toHaveCount(7);

    // The table alternative of the heatmap lists the five days done.
    await heat.getByText(t.showTable).click();
    await expect(heat.locator('[data-chart-table="heatmap"] tbody tr')).toHaveCount(5);

    // Definitions come from the registry.
    const goals = page.locator('[data-dashboard-section="goals"]');
    await goals.getByText(t.definitions.summary!).click();
    await expect(goals.locator('[data-definition]')).toHaveCount(5);

    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-dashboard]');
    await shot(page, `data-${locale}${locale === 'fa' ? '-phone-360' : '-desktop'}`);
    await shot(page, `table-${locale}`, '[data-dashboard-chart="heatmap"]');

    // Day granularity asks the server for days.
    const days = page.waitForResponse(
      (r) =>
        r.url().includes('/analytics/metrics?ids=habits.completion_rate') &&
        r.url().includes('period=day'),
    );
    await trend.getByRole('button', { name: t.trend.day }).click();
    await days;
    await expect(trend.locator('[data-trend-bar]')).toHaveCount(30);

    // A custom range is read in whole weeks.
    await page.getByRole('button', { name: t.period.custom }).click();
    await page.locator('[data-dashboard-from]').fill(addDays(today, -27));
    await page.locator('[data-dashboard-to]').fill(today);
    const custom = page.waitForResponse(
      (r) =>
        r
          .url()
          .includes(`/analytics/metrics?period=week&from=${addDays(today, -27)}&to=${today}`) &&
        r.status() === 200,
    );
    await page.getByRole('button', { name: t.period.apply }).click();
    await custom;
    await expect(page.locator('[data-dashboard]')).toHaveAttribute('data-mode', 'custom');
    await expect(page.locator('[data-dashboard-range]')).toBeVisible();
  });
}
