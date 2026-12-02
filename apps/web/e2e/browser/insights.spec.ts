import type { Page } from '@playwright/test';
import type { InsightsResponse } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The insights page in a real browser against the real API (backlog P6-03, ADR-0057): a new
 * account sees the "not enough data yet" empty state; an account with a habit checked off on
 * every day since it started (16 days ago) sees the server's high-completion insight with its
 * confidence, evidence ("Why am I seeing this?"), action link and success measure; Persian RTL
 * with Persian digits on a 360 px phone (no sideways scroll, 44 px targets).
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type InsightMessages = {
  emptyTitle: string;
  emptyAction: string;
  confidence: Record<string, string>;
  links: Record<string, string>;
  evidence: { why: string };
  types: Record<string, { title: string }>;
};
const text = (locale: Locale) =>
  (messages(locale) as unknown as { insights: InsightMessages }).insights;

const SHOTS = process.env.INSIGHTS_SHOTS;
const MIN_TARGET = 44;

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

/** A daily habit started 16 days ago and checked off on every day before today. */
async function seed(page: Page, name: string): Promise<string> {
  const today = await apiToday(page);
  const { habit } = await api<{ habit: { id: string } }>(page, 'POST', '/habits', {
    name,
    type: 'binary',
    schedule: { kind: 'daily' },
    startsOn: addDays(today, -16),
  });
  for (let back = 16; back >= 1; back -= 1) {
    await api(page, 'POST', `/habits/${habit.id}/check-ins`, {
      operationId: crypto.randomUUID(),
      localDate: addDays(today, -back),
      action: 'set',
      value: 1,
    });
  }
  return habit.id;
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
  // Fixed elements (bottom bar, capture button) would be drawn mid-page: hidden through the
  // CSSOM, since the screenshot `style` option injects a <style> the CSP blocks.
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  if (selector)
    await page
      .locator(selector)
      .first()
      .screenshot({ path: `${SHOTS}/${name}.png` });
  else await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  await hide('');
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: a new account sees "not enough data yet"`, async ({ page }) => {
    test.setTimeout(90_000);
    const t = text(locale);
    await page.setViewportSize(locale === 'fa' ? { width: 360, height: 780 } : viewports.desktop);
    await signUpAndSignIn(page, locale);
    await page.goto(`/${locale}/insights`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    const empty = page.locator('[data-insights-empty]');
    await expect(empty.getByRole('heading', { name: t.emptyTitle })).toBeVisible();
    await expect(page.locator('[data-insight]')).toHaveCount(0);
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-insights-empty]');
    await shot(page, `empty-${locale}${locale === 'fa' ? '-phone-360' : '-desktop'}`);
    await empty.getByRole('link', { name: t.emptyAction }).click();
    await expect(page).toHaveURL(`/${locale}/habits`);
  });

  test(`/${locale}: an account with enough data sees an evidence-backed insight${locale === 'fa' ? ' in RTL on a 360 px phone' : ''}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const t = text(locale);
    await page.setViewportSize(viewports.desktop);
    await signUpAndSignIn(page, locale);
    const name = locale === 'en' ? 'Morning walk' : 'پیاده‌روی صبح';
    const habitId = await seed(page, name);
    if (locale === 'fa') await page.setViewportSize({ width: 360, height: 780 });

    const response = page.waitForResponse(
      (r) => r.url() === `${E2E_API_BASE_URL}/insights` && r.status() === 200,
    );
    await page.goto(`/${locale}/insights`);
    const server = (await (await response).json()) as InsightsResponse;
    const insight = server.insights.find((i) => i.type === 'high_completion');
    expect(insight, 'the server reports high completion').toBeDefined();
    expect(insight!.subject).toEqual({ kind: 'habit', id: habitId, name });
    expect(insight!.confidence).not.toBe('high'); // at most 16 judged days: below the high bar

    const card = page.locator(`[data-insight-id="${insight!.id}"]`);
    await expect(card.getByRole('heading', { level: 2, name })).toBeVisible();
    await expect(card.locator('[data-insight-confidence]')).toHaveText(
      t.confidence[insight!.confidence]!,
    );
    await expect(card).toContainText(t.types.high_completion!.title);
    const judged = String(insight!.evidence.sampleSize);
    const digits =
      locale === 'fa' ? judged.replace(/[0-9]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]!) : judged;
    await expect(card.locator('[data-insight-description]')).toContainText(digits);
    if (locale === 'fa') {
      await expect(card.locator('[data-insight-description]')).not.toContainText(judged);
    }
    await shot(page, `insights-${locale}${locale === 'fa' ? '-phone-360' : '-desktop'}`);

    const summary = card.getByText(t.evidence.why);
    await summary.click();
    await expect(card.locator('[data-insight-range]')).toBeVisible();
    await expect(card.locator('[data-insight-table] tbody tr')).toHaveCount(4);
    await shot(page, `evidence-${locale}`, `[data-insight-id="${insight!.id}"]`);

    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-insights]');
    await card.getByRole('link', { name: t.links.habit }).click();
    await expect(page).toHaveURL(`/${locale}/habits/${habitId}`);
  });
}
