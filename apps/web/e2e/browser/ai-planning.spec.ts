import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, viewports, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * AI goal breakdown and weekly planning in a real browser against the real API (backlog P7-06,
 * ADR-0066). The suite's API runs the deterministic, offline `fake` provider: a breakdown is a
 * fixed three-milestone plan, and a weekly plan explains each block the schedule engine placed.
 * Nothing is created until Apply.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[13]/],
});

type Tree = { [key: string]: string | Tree };
const pt = (locale: Locale) => (messages(locale) as unknown as Tree).aiPlanning as Tree;
const s = (tree: Tree, ...path: string[]) =>
  path.reduce<string | Tree>((node, key) => (node as Tree)[key]!, tree) as string;

const SHOTS = process.env.AI_PLANNING_SHOTS;
const MIN_TARGET = 44;
const PHONE = { width: 360, height: 780 };

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
  );
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
  await fixed.evaluateAll((els) =>
    els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
  );
}

/** Calls the API from the page with the session's CSRF token (test data setup). */
async function apiCall<T = unknown>(page: Page, method: string, path: string, body?: unknown) {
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
      return { status: res.status, json: (await res.json().catch(() => null)) as T };
    },
    { api: E2E_API_BASE_URL, method, path, body },
  );
}

async function optIn(page: Page) {
  const res = await apiCall(page, 'PUT', '/ai/settings', { enabled: true, consent: true });
  expect(res.status).toBe(200);
}

const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every control of `scope` is at least 44×44 px (a checkbox's target is its wrapper). */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              for (const el of root.querySelectorAll<HTMLElement>(
                'button, a[href], select, input:not([type="checkbox"])',
              )) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
                if (box.width < min - 0.5 || box.height < min - 0.5) {
                  out.push(`${el.getAttribute('aria-label') ?? el.textContent?.trim()}`);
                }
              }
              for (const el of root.querySelectorAll<HTMLElement>('input[type="checkbox"]')) {
                const box = el.parentElement!.getBoundingClientRect();
                if (box.width < min - 0.5 || box.height < min - 0.5) out.push('checkbox');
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

test.describe('AI goal breakdown · en desktop', () => {
  test('review, deselect, edit and apply: the milestones appear on the goal', async ({ page }) => {
    const t = pt('en');
    await page.setViewportSize(viewports.desktop);
    await signUpAndSignIn(page, 'en');
    await optIn(page);
    const goal = await apiCall<{ id: string }>(page, 'POST', '/goals', {
      title: 'Learn Persian calligraphy',
      type: 'personal',
    });
    expect(goal.status).toBe(201);
    await page.goto(`/en/goals/${goal.json.id}`);
    await page.getByRole('button', { name: s(t, 'breakdown', 'button') }).click();

    const sheet = page.locator('[data-ai-breakdown-sheet]');
    await expect(sheet.locator('[data-ai-breakdown-milestone]')).toHaveCount(3);
    await expect(sheet.locator('[data-ai-breakdown-task]')).toHaveCount(4);
    // Nothing exists yet.
    const before = await apiCall<{ milestones: unknown[] }>(
      page,
      'GET',
      `/goals/${goal.json.id}/progress`,
    );
    expect(before.json.milestones).toHaveLength(0);

    // Deselect the third milestone and its task; rename the first.
    await sheet.getByRole('checkbox', { name: 'Include milestone Finish strong' }).uncheck();
    await sheet
      .getByRole('checkbox', { name: 'Include task Review progress and adjust' })
      .uncheck();
    const firstTitle = sheet
      .locator('[data-ai-breakdown-milestone="m1"]')
      .locator('[data-ai-plan-title]')
      .first();
    await firstTitle.fill('Gather brushes and ink');
    await expect(sheet.locator('[data-ai-plan-apply]')).toHaveText('Apply 5 items');
    await expectTouchTargets(page, '[data-ai-breakdown-sheet]');
    await shot(page, 'breakdown-en-desktop');

    await sheet.locator('[data-ai-plan-apply]').click();
    await expect(sheet).toBeHidden();
    await expect(page.locator('[data-slot="toast"]').last()).toContainText('Added 5 items.');
    const milestones = page.locator('[data-section="milestones"]');
    await expect(milestones).toContainText('Gather brushes and ink');
    await expect(milestones).toContainText('Build momentum');
    await expect(milestones).not.toContainText('Finish strong');
    const tasks = await apiCall<{ data: { title: string; goalId: string | null }[] }>(
      page,
      'GET',
      '/tasks',
    );
    expect(tasks.json.data.map((x) => x.goalId)).toEqual([
      goal.json.id,
      goal.json.id,
      goal.json.id,
    ]);
  });

  test('with the coach off the sheet links to the AI settings and calls nothing', async ({
    page,
  }) => {
    const t = pt('en');
    await page.setViewportSize(viewports.desktop);
    await signUpAndSignIn(page, 'en');
    const goal = await apiCall<{ id: string }>(page, 'POST', '/goals', {
      title: 'Read 12 books',
      type: 'personal',
    });
    let called = false;
    page.on('request', (r) => {
      if (r.url().includes('/breakdown')) called = true;
    });
    await page.goto(`/en/goals/${goal.json.id}`);
    await page.getByRole('button', { name: s(t, 'breakdown', 'button') }).click();
    const off = page.locator('[data-ai-plan-off]');
    await expect(off).toContainText(s(t, 'off'));
    await expect(off.getByRole('link', { name: s(t, 'settingsLink') })).toHaveAttribute(
      'href',
      '/en/settings/ai',
    );
    expect(called).toBe(false);
  });
});

test.describe('AI weekly plan · fa phone RTL', () => {
  test('Persian sheet at 360 px with rationale and 44 px targets; apply adds the blocks', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const t = pt('fa');
    await page.setViewportSize(PHONE);
    await signUpAndSignIn(page, 'fa');
    await optIn(page);
    // A week fully in the future: no "now" or date-boundary effects.
    const date = addDays(new Date().toISOString().slice(0, 10), 14);
    for (const [i, title] of ['نوشتن گزارش', 'آماده‌کردن اسلایدها', 'تماس با بانک'].entries()) {
      const res = await apiCall(page, 'POST', '/tasks', {
        title,
        estimatedMinutes: 60 + i * 30,
        priority: 'high',
      });
      expect(res.status).toBe(201);
    }
    await page.goto(`/fa/planner?view=week&date=${date}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.getByRole('button', { name: s(t, 'week', 'button') }).click();

    const sheet = page.locator('[data-ai-week-sheet]');
    await expect(sheet.locator('[data-ai-week-block]')).toHaveCount(3);
    await expect(sheet.locator('[data-ai-week-rationale]').first()).toContainText('وقت آزاد');
    // Persian digits in the times and the apply button.
    await expect(sheet.locator('[data-ai-week-block]').first()).toContainText('۹');
    await expect(sheet.locator('[data-ai-plan-apply]')).toContainText('۳');
    await expectNoPageOverflow(page);
    // Wait for the dialog's opening animation before measuring.
    await expect(sheet).toHaveCSS('opacity', '1');
    await expectTouchTargets(page, '[data-ai-week-sheet]');
    await shot(page, 'week-plan-fa-phone-360');

    // Untick one block, apply the other two.
    await sheet.locator('[data-ai-plan-toggle]').nth(2).uncheck();
    await expect(sheet.locator('[data-ai-plan-apply]')).toContainText('۲');
    await sheet.locator('[data-ai-plan-apply]').click();
    await expect(sheet).toBeHidden();
    await expect(page.locator('[data-slot="toast"]').last()).toContainText('۲');
    // Any 7-day week holding `date` lies in date−6..date+7: 14 days, the planner's range cap.
    const view = await apiCall<{ blocks: { taskId: string | null; title: string }[] }>(
      page,
      'GET',
      `/planner?from=${addDays(date, -6)}&to=${addDays(date, 7)}`,
    );
    expect(view.status).toBe(200);
    expect(view.json.blocks.filter((b) => b.taskId !== null)).toHaveLength(2);
    await expect(
      page.locator('[data-planner-block]').filter({ hasText: 'نوشتن گزارش' }).first(),
    ).toBeAttached();
    await expectNoPageOverflow(page);
  });
});
