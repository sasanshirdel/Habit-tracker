import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, E2E_QUEUE_PREFIX, SIGNED_OUT, viewports, type Locale } from './env';
import { expect, messages, test, waitForTemplate, type OutboxEmail } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Email notifications (backlog P8-06, ADR-0072) end to end: the real API, the real worker (file
 * outbox, `MAIL_TRANSPORT=outbox`) and Chromium. Each test signs up its own account, marks the
 * address verified in the database (the verification flow itself is `verify-email.spec.ts`), turns
 * on email for weekly/monthly reviews in Settings, then raises one notification the way
 * `NotificationService.notify` stores it — the notification row plus a queued email delivery — and
 * enqueues its `notifications.deliver` job on the suite's queue (the generated-review producer runs
 * hourly and is covered by the API's integration tests). The worker renders and "sends" the email;
 * the test reads it from the outbox, checks the language, subject and RFC 8058 headers, follows the
 * footer's unsubscribe link, confirms, and sees the preference off in Settings. English on a
 * desktop; Persian RTL on a 360 px phone.
 */
// The signed-out probes answer 401; the tampered link's check answers 400 (one combined pattern).
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[01]/],
});

const SHOTS = process.env.EMAIL_SHOTS;
const MIN_TARGET = 44;

type UnsubscribeMessages = Record<string, string>;
const texts = (locale: Locale) => {
  const m = messages(locale) as unknown as {
    auth: { unsubscribe: UnsubscribeMessages };
    notifications: {
      categories: Record<string, string>;
      templates: Record<string, Record<string, string>>;
    };
    settings: { notifications: { saved: string } };
  };
  return {
    unsubscribe: m.auth.unsubscribe,
    category: m.notifications.categories.reports!,
    subject: m.notifications.templates.reviewWeeklyReady!.title!,
    saved: m.settings.notifications.saved,
  };
};

/** Resolves a package the API already ships with (no new dependency; e2e only). */
const fromApi = createRequire(join(import.meta.dirname, '../../../api/package.json'));

function pgClient() {
  const adapter = fromApi.resolve('@prisma/adapter-pg');
  const pg = createRequire(adapter)('pg') as {
    Client: new (options: { connectionString: string }) => {
      connect(): Promise<void>;
      query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
      end(): Promise<void>;
    };
  };
  return new pg.Client({ connectionString: process.env.DATABASE_URL! });
}

/** BullMQ's `Queue` from the API's dependencies, on the suite's Redis and queue prefix. */
async function enqueueDelivery(deliveryId: string): Promise<void> {
  const { Queue } = fromApi('bullmq') as {
    Queue: new (
      name: string,
      options: { connection: Record<string, unknown>; prefix: string },
    ) => {
      add(name: string, data: unknown, options: Record<string, unknown>): Promise<unknown>;
      close(): Promise<void>;
    };
  };
  const url = new URL(process.env.REDIS_URL!);
  const queue = new Queue('system', {
    connection: {
      host: url.hostname,
      port: Number(url.port || 6379),
      ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
      ...(url.pathname.length > 1 ? { db: Number(url.pathname.slice(1)) } : {}),
      ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
      maxRetriesPerRequest: null,
    },
    prefix: E2E_QUEUE_PREFIX,
  });
  try {
    await queue.add(
      'notifications.deliver',
      { deliveryId },
      { jobId: `notification-delivery-${deliveryId}`, attempts: 3 },
    );
  } finally {
    await queue.close();
  }
}

async function sessionUser(page: Page): Promise<{ id: string; email: string }> {
  return page.evaluate(async (base) => {
    const res = await fetch(`${base}/auth/session`, { credentials: 'include' });
    return ((await res.json()) as { user: { id: string; email: string } }).user;
  }, E2E_API_BASE_URL);
}

/** The test producer: a weekly-review notification with a queued email delivery, enqueued. */
async function raiseNotification(userId: string): Promise<void> {
  const db = pgClient();
  await db.connect();
  let deliveryId: string;
  try {
    const n = await db.query(
      `INSERT INTO notifications (id, user_id, category, type, title_key, body_key, params, link, dedupe_key, created_at, expires_at)
       VALUES (gen_random_uuid(), $1, 'reports', 'review.weekly_ready', 'reviewWeeklyReady.title', 'reviewWeeklyReady.body', '{}'::jsonb, '/reviews', $2, now(), now() + interval '90 days')
       RETURNING id`,
      [userId, `e2e-email-${Date.now()}`],
    );
    const d = await db.query(
      `INSERT INTO notification_deliveries (id, notification_id, user_id, channel, status, scheduled_at)
       VALUES (gen_random_uuid(), $1, $2, 'email', 'queued', now()) RETURNING id`,
      [n.rows[0]!.id, userId],
    );
    deliveryId = d.rows[0]!.id as string;
  } finally {
    await db.end();
  }
  await enqueueDelivery(deliveryId);
}

async function markVerified(userId: string): Promise<void> {
  const db = pgClient();
  await db.connect();
  try {
    await db.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [userId]);
  } finally {
    await db.end();
  }
}

function unsubscribeLinkIn(email: OutboxEmail): string {
  const match = /href="(https?:\/\/[^"]+\/auth\/unsubscribe#token=[A-Za-z0-9_.%-]+)"/.exec(
    email.html,
  );
  if (!match) throw new Error('no unsubscribe link in the email');
  return match[1]!;
}

async function screenshotEmail(page: Page, email: OutboxEmail, name: string) {
  if (!SHOTS) return;
  const file = join(SHOTS, `${name}.html`);
  writeFileSync(file, email.html);
  const viewer = await page.context().newPage();
  await viewer.setViewportSize({ width: 640, height: 900 });
  await viewer.goto(`file://${file}`);
  await viewer.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
  await viewer.close();
}

async function expectTouchTargets(page: Page, scope: string) {
  const small = await page.locator(`${scope} button, ${scope} a[href]`).evaluateAll(
    (els, min) =>
      els
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.width < min || r.height < min);
        })
        .map((el) => el.outerHTML.slice(0, 80)),
    MIN_TARGET,
  );
  expect(small).toEqual([]);
}

async function journey(page: Page, locale: Locale) {
  const t = texts(locale);
  await signUpAndSignIn(page, locale);
  const user = await sessionUser(page);
  await markVerified(user.id);

  // Turn email on for weekly and monthly reviews.
  await page.goto(`/${locale}/settings/notifications`);
  const reportsEmail = page.locator('[data-pref="reports.email"]');
  await expect(reportsEmail).toBeEnabled({ timeout: 20_000 });
  await expect(page.locator('[data-email-unverified]')).toHaveCount(0);
  await reportsEmail.check();
  await expect(page.getByText(t.saved).first()).toBeVisible();

  await raiseNotification(user.id);
  const email = await waitForTemplate(user.email, 'notifications.email');
  expect(email.locale).toBe(locale);
  expect(email.subject).toBe(t.subject);
  expect(email.html).toContain(`<html lang="${locale}" dir="${locale === 'fa' ? 'rtl' : 'ltr'}">`);
  expect(email.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  expect(email.headers?.['List-Unsubscribe']).toMatch(
    /^<http:\/\/127\.0\.0\.1:4100\/api\/v1\/notifications\/unsubscribe\?token=[^>]+>$/,
  );
  expect(email.html).not.toMatch(/<img|<script/i);
  return { t, email };
}

test('/en: the review email arrives in English; the footer link unsubscribes after confirming', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const { t, email } = await journey(page, 'en');
  await screenshotEmail(page, email, 'email-en');

  await page.goto(unsubscribeLinkIn(email));
  // The token left the address bar; the page asks first (opening the link changes nothing).
  await expect(page.locator('[data-unsubscribe-step="ready"]')).toBeVisible({ timeout: 20_000 });
  expect(new URL(page.url()).hash).toBe('');
  await expect(
    page.getByText(t.unsubscribe.question!.replace('{category}', t.category)),
  ).toBeVisible();
  await page.locator('[data-unsubscribe-confirm]').click();
  await expect(page.locator('[data-unsubscribe-step="done"]')).toBeVisible();
  await expect(page.getByRole('heading', { name: t.unsubscribe.doneTitle })).toBeFocused();

  await page.locator('[data-unsubscribe-manage]').click();
  await expect(page).toHaveURL(/\/en\/settings\/notifications$/);
  await expect(page.locator('[data-pref="reports.email"]')).not.toBeChecked({ timeout: 20_000 });
  await expect(page.locator('[data-pref="reports.in_app"]')).toBeChecked();
});

test('/fa: the email is Persian RTL; the confirm page on a 360 px phone unsubscribes', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const { t, email } = await journey(page, 'fa');
  await screenshotEmail(page, email, 'email-fa');

  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(unsubscribeLinkIn(email));
  await expect(page.locator('[data-unsubscribe-step="ready"]')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(
    page.getByText(t.unsubscribe.question!.replace('{category}', t.category)),
  ).toBeVisible();
  await expectTouchTargets(page, '[data-unsubscribe-step]');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'unsubscribe-fa-360.png'), fullPage: true });
  await page.locator('[data-unsubscribe-confirm]').click();
  await expect(page.locator('[data-unsubscribe-step="done"]')).toBeVisible();
  if (SHOTS)
    await page.screenshot({ path: join(SHOTS, 'unsubscribe-fa-360-done.png'), fullPage: true });

  await page.goto('/fa/settings/notifications');
  await expect(page.locator('[data-pref="reports.email"]')).not.toBeChecked({ timeout: 20_000 });

  // A tampered link: one "doesn't work" message, nothing else changes.
  await page.goto(`${unsubscribeLinkIn(email).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))}`);
  await expect(page.locator('[data-unsubscribe-step="invalid"]')).toBeVisible({ timeout: 20_000 });
});
