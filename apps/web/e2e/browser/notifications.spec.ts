import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * The in-app notification centre and notification preferences in a real browser against the real
 * API (backlog P8-04, ADR-0070). Reminders arrive with #75, so the test is the producer: it inserts
 * notification rows (message keys + parameters, as `NotificationService.notify` stores them) for its
 * own fresh account straight into the database the API under test uses. The generated-review
 * producer is covered by `apps/api/test/generated-reviews.int.test.ts`.
 *
 * English on a desktop: the bell's badge, the list (known keys rendered, an unknown key shown with
 * the generic title), mark read, read all, dismiss, the empty state, then the preferences matrix
 * (push available — the suite's API has ephemeral VAPID keys since P8-05 — and email disabled
 * until the address is verified, P8-06) and quiet hours. Persian RTL on a 360 px phone: Persian digits in
 * the badge, 44 px targets and no sideways scroll on both pages.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type NotificationMessages = {
  title: string;
  markRead: string;
  markAllRead: string;
  allRead: string;
  empty: string;
  fallbackTitle: string;
  templates: Record<string, { title: string; body: string }>;
  categories: Record<string, string>;
};
type SettingsMessages = {
  verifyFirst: string;
  emailUnverified: string;
  quietEnabled: string;
  saveQuiet: string;
  saved: string;
  channels: Record<string, string>;
};
const texts = (locale: Locale) =>
  (messages(locale) as unknown as { notifications: NotificationMessages }).notifications;
const settingsTexts = (locale: Locale) =>
  (messages(locale) as unknown as { settings: { notifications: SettingsMessages } }).settings
    .notifications;

const SHOTS = process.env.NOTIF_SHOTS;
const MIN_TARGET = 44;

/** `pg` without a new dependency: the driver the API's Prisma adapter already ships with. */
function pgClient() {
  const fromApi = createRequire(join(import.meta.dirname, '../../../api/package.json'));
  const adapter = fromApi.resolve('@prisma/adapter-pg');
  const pg = createRequire(adapter)('pg') as {
    Client: new (options: { connectionString: string }) => {
      connect(): Promise<void>;
      query(sql: string, params: unknown[]): Promise<unknown>;
      end(): Promise<void>;
    };
  };
  return new pg.Client({ connectionString: process.env.DATABASE_URL! });
}

async function userId(page: Page): Promise<string> {
  const id = await page.evaluate(async (base) => {
    const res = await fetch(`${base}/auth/session`, { credentials: 'include' });
    return ((await res.json()) as { user: { id: string } }).user.id;
  }, E2E_API_BASE_URL);
  return id;
}

interface Seed {
  titleKey: string;
  bodyKey: string | null;
  minutesAgo: number;
}

/** The test producer: notification rows for the signed-in user, newest last in `rows`. */
async function seed(page: Page, rows: Seed[]): Promise<void> {
  const id = await userId(page);
  const db = pgClient();
  await db.connect();
  try {
    for (const row of rows) {
      await db.query(
        `INSERT INTO notifications (id, user_id, category, type, title_key, body_key, params, link, created_at, expires_at)
         VALUES (gen_random_uuid(), $1, 'reports', 'test.e2e', $2, $3, '{}'::jsonb, '/reviews',
                 now() - make_interval(mins => $4::int), now() + interval '90 days')`,
        [id, row.titleKey, row.bodyKey, row.minutesAgo],
      );
    }
  } finally {
    await db.end();
  }
}

const THREE: Seed[] = [
  { titleKey: 'someFutureType.title', bodyKey: null, minutesAgo: 30 },
  { titleKey: 'reviewMonthlyReady.title', bodyKey: 'reviewMonthlyReady.body', minutesAgo: 20 },
  { titleKey: 'reviewWeeklyReady.title', bodyKey: 'reviewWeeklyReady.body', minutesAgo: 10 },
];

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ min, scope }) => {
            const out: string[] = [];
            for (const root of document.querySelectorAll(scope)) {
              const els = [
                ...(root.matches('a[href], button') ? [root as HTMLElement] : []),
                ...root.querySelectorAll<HTMLElement>('button, a[href], label, input[type=time]'),
              ];
              for (const el of els) {
                const box = el.getBoundingClientRect();
                if (box.width === 0 && box.height === 0) continue;
                if (box.height < min - 0.5 || (el.tagName !== 'LABEL' && box.width < min - 0.5)) {
                  out.push(
                    `${el.textContent?.trim() || el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
                  );
                }
              }
            }
            return out;
          },
          { min: MIN_TARGET, scope },
        ),
      { message: 'controls smaller than 44×44 px', timeout: 5_000 },
    )
    .toEqual([]);
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  await hide('');
}

const bell = (page: Page) => page.locator('[data-notification-bell]');
const badge = (page: Page) => page.locator('[data-notification-badge]');

test('/en: bell badge, list, mark read, read all, dismiss, then preferences and quiet hours', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const t = texts('en');
  const ts = settingsTexts('en');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'en');
  await expect(bell(page)).toBeVisible({ timeout: 20_000 });
  await expect(bell(page)).toHaveAttribute('data-unread-count', '0');
  await expect(badge(page)).toHaveCount(0);

  await seed(page, THREE);
  await page.reload();
  await expect(badge(page)).toHaveText('3', { timeout: 20_000 });
  await expect(bell(page)).toHaveAccessibleName(/3 unread/);

  await bell(page).click();
  await expect(page).toHaveURL(/\/en\/notifications$/);
  const items = page.locator('[data-notification-item]');
  await expect(items).toHaveCount(3, { timeout: 20_000 });
  // Newest first; keys rendered in English; an unknown key shows the generic title.
  await expect(items.nth(0)).toContainText(t.templates.reviewWeeklyReady!.title);
  await expect(items.nth(0)).toContainText(t.templates.reviewWeeklyReady!.body);
  await expect(items.nth(1)).toContainText(t.templates.reviewMonthlyReady!.title);
  await expect(items.nth(2)).toContainText(t.fallbackTitle);
  await expect(page.locator('[data-notification-list]')).not.toContainText('someFutureType');
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-notifications-view]');
  await expectTouchTargets(page, '[data-notification-bell]');
  await shot(page, 'list-en-desktop');

  // Mark one read: the badge follows.
  await items.nth(0).getByRole('button', { name: t.markRead }).click();
  await expect(items.nth(0)).toHaveAttribute('data-read', 'true');
  await expect(badge(page)).toHaveText('2');
  // Unread only, then read all.
  await page.locator('[data-notification-filter="unread"]').click();
  await expect(items).toHaveCount(2);
  await page.getByRole('button', { name: t.markAllRead }).click();
  await expect(page.locator('[data-notifications-empty]')).toBeVisible();
  await expect(badge(page)).toHaveCount(0);
  await page.locator('[data-notification-filter="all"]').click();
  await expect(items).toHaveCount(3);
  // Dismiss removes it from the list for good.
  await items.nth(2).locator('[data-notification-dismiss]').click();
  await expect(items).toHaveCount(2);
  await page.reload();
  await expect(items).toHaveCount(2, { timeout: 20_000 });
  // Open follows the link.
  await items.nth(0).locator('[data-notification-open]').click();
  await expect(page).toHaveURL(/\/en\/reviews$/);

  // Preferences.
  await page.goto('/en/settings/notifications');
  const matrix = page.locator('[data-notification-matrix]');
  await expect(matrix).toBeVisible({ timeout: 20_000 });
  // P8-06: email is available in the suite, but this fresh account's address is unverified.
  await expect(matrix.getByText(ts.verifyFirst)).toHaveCount(1);
  await expect(page.locator('[data-email-unverified]')).toHaveText(ts.emailUnverified);
  await expect(page.locator('[data-pref="reports.push"]')).toBeEnabled();
  await expect(page.locator('[data-pref="reports.email"]')).toBeDisabled();
  const reportsInApp = page.locator('[data-pref="reports.in_app"]');
  await expect(reportsInApp).toBeChecked();
  await expectTouchTargets(page, '[data-notification-preferences]');
  await shot(page, 'preferences-en-desktop');
  await reportsInApp.uncheck();
  await expect(page.getByText(ts.saved).first()).toBeVisible();
  await page.getByLabel(ts.quietEnabled).check();
  await page.locator('[data-quiet-start]').fill('21:30');
  await page.locator('[data-quiet-end]').fill('06:45');
  await page.getByRole('button', { name: ts.saveQuiet }).click();
  await expect(page.locator('[data-quiet-hours="on"]')).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-pref="reports.in_app"]')).not.toBeChecked({ timeout: 20_000 });
  await expect(page.locator('[data-pref="habits.in_app"]')).toBeChecked();
  await expect(page.locator('[data-quiet-start]')).toHaveValue('21:30');
  await expect(page.locator('[data-quiet-end]')).toHaveValue('06:45');
});

test('/fa: badge in Persian digits, the centre and the preferences on a 360 px phone (RTL)', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const t = texts('fa');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'fa');
  await seed(page, THREE.slice(1));

  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/fa/notifications');
  await expect(page.locator('html')).toHaveAttribute('dir', directionOf.fa);
  await expect(badge(page)).toHaveText('۲', { timeout: 20_000 });
  const items = page.locator('[data-notification-item]');
  await expect(items).toHaveCount(2, { timeout: 20_000 });
  await expect(items.nth(0)).toContainText(t.templates.reviewWeeklyReady!.title);
  expect(await page.locator('[data-notification-list]').textContent()).not.toMatch(/[0-9]/);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-notifications-view]');
  await expectTouchTargets(page, '[data-notification-bell]');
  await shot(page, 'list-fa-phone-360');

  await items.nth(1).getByRole('button', { name: t.markRead }).click();
  await expect(badge(page)).toHaveText('۱');

  await page.goto('/fa/settings/notifications');
  await expect(page.locator('[data-notification-matrix]')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-notification-matrix]')).toContainText(t.categories.reports!);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-notification-preferences]');
  await shot(page, 'preferences-fa-phone-360');
});
