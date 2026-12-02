import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { GeneratedReviewPayload } from '@habit/shared-types';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Generated weekly and monthly reviews on the reviews page in a real browser against the real API
 * (backlog P6-06, ADR-0060). The hourly job only stores a period once it has closed, and the
 * browser clock cannot go back in time, so each test seeds its own account: a real habit through
 * the API, then one generated review row inserted into the database (the job's own generation is
 * covered by `apps/api/test/generated-reviews.int.test.ts`). English on a desktop: no review yet,
 * then the weekly review with its five sections, evidence and links, then the monthly one. Persian
 * RTL on a 360 px phone: Persian digits and Solar Hijri dates, 44 px targets, no sideways scroll.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type GeneratedMessages = {
  kinds: Record<string, string>;
  none: Record<string, string>;
  sections: Record<string, string>;
  deleted: Record<string, string>;
};
const texts = (locale: Locale) =>
  (messages(locale) as unknown as { reviews: { generated: GeneratedMessages } }).reviews.generated;

const SHOTS = process.env.GEN_REVIEWS_SHOTS;
const MIN_TARGET = 44;

/**
 * `pg` without a new dependency: the driver the API's Prisma adapter already ships with, resolved
 * from `apps/api` (e2e only; DATABASE_URL is the database the API under test uses).
 */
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

const ISO_START = { monday: 1, saturday: 6, sunday: 7 } as const;
const isoWeekday = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

/** The last closed week of the user's week start: the week containing `today − 7`. */
function lastClosedWeek(today: string, weekStart: keyof typeof ISO_START) {
  const d = addDays(today, -7);
  const start = addDays(d, -((isoWeekday(d) - ISO_START[weekStart] + 7) % 7));
  return { start, end: addDays(start, 6) };
}

/** Seeds a habit (done on 6 of the 7 days of the last closed week) and one generated review. */
async function seed(page: Page, kind: 'weekly' | 'monthly', habitName: string) {
  const today = await apiToday(page);
  const prefs = await api<{
    timezone: string;
    weekStart: 'monday' | 'saturday' | 'sunday';
    calendar: 'gregorian' | 'solar_hijri';
  }>(page, 'GET', '/account/preferences');
  const { user } = await api<{ user: { id: string } }>(page, 'GET', '/auth/session');
  const week = lastClosedWeek(today, prefs.weekStart);
  const { habit } = await api<{ habit: { id: string } }>(page, 'POST', '/habits', {
    name: habitName,
    type: 'binary',
    schedule: { kind: 'daily' },
    startsOn: addDays(week.start, -7),
  });
  // A Gregorian month of 28–31 days for the monthly row (the period check of the table).
  const first = `${today.slice(0, 7)}-01`;
  const monthEnd = addDays(first, -1);
  const period = kind === 'weekly' ? week : { start: `${monthEnd.slice(0, 7)}-01`, end: monthEnd };
  const weekdays = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    completed: 1,
    missed: weekday === isoWeekday(week.start) ? 1 : 0,
    rate: weekday === isoWeekday(week.start) ? 0.5 : 1,
  }));
  const payload: GeneratedReviewPayload = {
    rulesVersion: 1,
    kind,
    period,
    previous: { start: addDays(period.start, -7), end: addDays(period.start, -1) },
    asOf: addDays(period.end, 1),
    empty: false,
    achievements: {
      habits: [{ habitId: habit.id, completed: 6, missed: 1, rate: 0.8571 }],
      goalsCompleted: [],
      milestones: [],
      tasksCompleted: 4,
      taskIds: [],
      focusSeconds: 5400,
      focusSessions: 3,
      streaks: [{ habitId: habit.id, unit: 'day', length: 5 }],
    },
    consistency: {
      completed: 6,
      missed: 1,
      skipped: 0,
      completionRate: 0.8571,
      consistency: 0.8571,
      previousCompletionRate: 0.5,
      previousConsistency: 0.5,
      change: 0.3571,
      weekdays,
    },
    challenges: {
      habits: [],
      overdueTasks: 2,
      overdueTaskIds: [],
      offTrackGoals: [],
      weakWeekday: { weekday: isoWeekday(week.start), rate: 0.5, otherRate: 1, gap: 0.5 },
    },
    goals: [],
    nextActions: [
      { type: 'finish_overdue_tasks', source: 'rule', habitId: null, goalId: null, weekday: null },
      {
        type: 'plan_weekday',
        source: 'rule',
        habitId: habit.id,
        goalId: null,
        weekday: isoWeekday(week.start),
      },
    ],
  };
  const db = pgClient();
  await db.connect();
  try {
    await db.query(
      `INSERT INTO generated_reviews (id, user_id, kind, status, period_start, period_end, time_zone, week_start, calendar, rules_version, payload)
       VALUES (gen_random_uuid(), $1, $2, 'generated', $3::date, $4::date, $5, $6::week_start, $7::calendar_system, 1, $8::jsonb)`,
      [
        user.id,
        kind,
        period.start,
        period.end,
        prefs.timezone,
        prefs.weekStart,
        prefs.calendar,
        JSON.stringify(payload),
      ],
    );
  } finally {
    await db.end();
  }
  return { habitId: habit.id, period };
}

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
              for (const el of root.querySelectorAll<HTMLElement>(
                'button, a[href], summary, select',
              )) {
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
        ),
      { message: 'controls smaller than 44×44 px', timeout: 5_000 },
    )
    .toEqual([]);
}

async function shot(page: Page, name: string, options: { fullPage?: boolean } = {}) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: options.fullPage ?? true });
  await hide('');
}

/** A shot of one element with the sticky header, bottom bar and capture button hidden. */
async function sectionShot(page: Page, selector: string, name: string) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  const fixed = page.locator('header, [data-nav="bottom"], [data-capture-open="fab"]');
  const hide = (visibility: string) =>
    fixed.evaluateAll((els, v) => {
      for (const el of els) (el as HTMLElement).style.visibility = v;
    }, visibility);
  await hide('hidden');
  await page.locator(selector).screenshot({ path: `${SHOTS}/${name}.png` });
  await hide('');
}

async function openReviews(page: Page, locale: Locale) {
  await page.goto(`/${locale}/reviews`);
  await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
  await expect(page.locator('[data-generated-reviews]')).toBeVisible({ timeout: 20_000 });
}

test('/en: no review yet, then the weekly review with sections, evidence and links, then monthly', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const t = texts('en');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'en');

  await openReviews(page, 'en');
  const section = page.locator('[data-generated-reviews]');
  await expect(section.locator('[data-generated-none]')).toHaveText(t.none.weekly!);
  await section.scrollIntoViewIfNeeded();
  await shot(page, 'empty-en-desktop', { fullPage: false });

  const { habitId } = await seed(page, 'weekly', 'Morning walk');
  await seed(page, 'monthly', 'Evening read');
  await page.reload();
  const review = section.locator('[data-generated-review="weekly"]');
  await expect(review).toBeVisible({ timeout: 20_000 });
  await expect(review.getByRole('heading', { level: 3 })).toHaveText([
    t.sections.achievements!,
    t.sections.consistency!,
    t.sections.challenges!,
    t.sections.goals!,
    t.sections.next!,
  ]);
  await expect(review).toContainText('done on 86% of judged days (6 of 7)');
  await expect(review).toContainText('Up 36 percentage points from the previous period');
  await expect(review).toContainText('2 tasks were overdue when the period ended');
  await expect(review.locator('[data-generated-link="habit"]').first()).toHaveAttribute(
    'href',
    `/en/habits/${habitId}`,
  );
  // The evidence of consistency: the weekday table.
  await review
    .locator('[data-generated-section="consistency"] [data-generated-evidence] summary')
    .click();
  await expect(review.locator('[data-generated-weekdays] tbody tr')).toHaveCount(7);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-generated-reviews]');
  await section.scrollIntoViewIfNeeded();
  await sectionShot(page, '[data-generated-reviews]', 'weekly-en-desktop');

  // The link opens the habit.
  await review.locator('[data-generated-link="habit"]').first().click();
  await expect(page).toHaveURL(new RegExp(`/en/habits/${habitId}`));

  await openReviews(page, 'en');
  await section.getByRole('button', { name: t.kinds.monthly }).click();
  const monthly = section.locator('[data-generated-review="monthly"]');
  await expect(monthly).toBeVisible({ timeout: 20_000 });
  await expect(monthly).toContainText('90 minutes of focus in 3 sessions');
  await expectTouchTargets(page, '[data-generated-reviews]');
  await sectionShot(page, '[data-generated-reviews]', 'monthly-en-desktop');
});

test('/fa: the weekly review on a 360 px phone in RTL with Persian digits', async ({ page }) => {
  test.setTimeout(120_000);
  const t = texts('fa');
  await page.setViewportSize(viewports.desktop);
  await signUpAndSignIn(page, 'fa');
  await seed(page, 'weekly', 'پیاده‌روی صبح');

  await page.setViewportSize({ width: 360, height: 780 });
  await openReviews(page, 'fa');
  const section = page.locator('[data-generated-reviews]');
  const review = section.locator('[data-generated-review="weekly"]');
  await expect(review).toBeVisible({ timeout: 20_000 });
  await expect(review.getByRole('heading', { level: 3 }).first()).toHaveText(
    t.sections.achievements!,
  );
  await expect(review).toContainText('۸۶٪');
  await expect(review).toContainText('پیاده‌روی صبح');
  expect(await review.textContent()).not.toMatch(/[0-9]/);
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-generated-reviews]');
  // Next actions are numbered with Persian digits.
  await expect(review.locator('[data-generated-list="ordered"]')).toHaveCSS(
    'list-style-type',
    'persian',
  );
  await sectionShot(page, '[data-generated-reviews]', 'weekly-fa-phone-360');
});
