import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, E2E_QUEUE_PREFIX, SIGNED_OUT, viewports, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { addDays, apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * Reminders (backlog P8-07, ADR-0073) end to end: the real API, the real worker and Chromium. A
 * fresh account adds a daily habit with a reminder time two minutes ago (in its profile time zone)
 * in the habit dialog, the test enqueues one `reminders.scan` job on the suite's queue (the
 * scheduler itself runs it every five minutes; its timing and skip rules are covered by
 * `reminders.int.test.ts`), and the in-app centre shows the reminder in the page's language. The
 * reminder settings (time, opt-in inactivity nudge) are saved in Settings. English on a desktop;
 * Persian RTL on a 360 px phone.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

const SHOTS = process.env.REMINDER_SHOTS;
const MIN_TARGET = 44;

type Texts = {
  form: Record<string, string>;
  empty: { action: string };
  template: string;
  reminders: Record<string, string>;
  saved: string;
};
const texts = (locale: Locale): Texts => {
  const m = messages(locale) as unknown as {
    habits: { form: Record<string, string>; empty: { action: string } };
    notifications: { templates: Record<string, Record<string, string>> };
    settings: { notifications: { saved: string; reminders: Record<string, string> } };
  };
  return {
    form: m.habits.form,
    empty: m.habits.empty,
    template: m.notifications.templates.habitReminder!.title!,
    reminders: m.settings.notifications.reminders,
    saved: m.settings.notifications.saved,
  };
};

/** Resolves a package the API already ships with (no new dependency; e2e only). */
const fromApi = createRequire(join(import.meta.dirname, '../../../api/package.json'));

/** Enqueues one `reminders.scan` run on the suite's queue (what the five-minute schedule does). */
async function runReminderScan(): Promise<void> {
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
    await queue.add('reminders.scan', {}, { jobId: `e2e-reminders-${Date.now()}`, attempts: 1 });
  } finally {
    await queue.close();
  }
}

/** The profile time zone, as the API reports it with the notification preferences. */
async function profileTimeZone(page: Page): Promise<string> {
  return page.evaluate(async (base) => {
    const res = await fetch(`${base}/notification-preferences`, { credentials: 'include' });
    return ((await res.json()) as { timeZone: string }).timeZone;
  }, E2E_API_BASE_URL);
}

/** Local `HH:MM` in `timeZone`, `minutesAgo` minutes before now. */
function localTime(timeZone: string, minutesAgo: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    numberingSystem: 'latn',
  }).formatToParts(new Date(Date.now() - minutesAgo * 60_000));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get('hour')}:${get('minute')}`;
}

async function expectTouchTargets(page: Page, scope: string) {
  const small = await page.locator(`${scope} button, ${scope} input`).evaluateAll(
    (els, min) =>
      els
        .filter((el) => {
          const r = el.getBoundingClientRect();
          const box = el.getAttribute('type') === 'checkbox';
          return r.width > 0 && !box && (r.width < min || r.height < min);
        })
        .map((el) => el.outerHTML.slice(0, 80)),
    MIN_TARGET,
  );
  expect(small).toEqual([]);
}

async function journey(page: Page, locale: Locale, shot: string) {
  const t = texts(locale);
  const name = locale === 'fa' ? `مطالعه ${Date.now() % 100_000}` : `Read ${Date.now() % 100_000}`;
  await signUpAndSignIn(page, locale);
  const timeZone = await profileTimeZone(page);
  const today = await apiToday(page);

  await page.getByRole('button', { name: t.empty.action }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t.form.name!, { exact: true }).fill(name);
  await dialog.getByLabel(t.form.startsOn!, { exact: true }).fill(addDays(today, -14));
  const section = dialog.locator('[data-field="reminderTimes"]');
  await expect(section.getByText(t.form.remindersEmpty!)).toBeVisible();
  await section.locator('[data-reminder-time-add]').click();
  const time = localTime(timeZone, 2);
  await section.locator('[data-reminder-time="0"] input').fill(time);
  await expect(section.locator('[data-reminder-time="0"] input')).toHaveValue(time);
  await expectTouchTargets(page, '[data-field="reminderTimes"]');
  await section.scrollIntoViewIfNeeded();
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${shot}-habit-editor.png`) });

  const created = page.waitForResponse(
    (r) => r.url() === `${E2E_API_BASE_URL}/habits` && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: t.form.create! }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  expect(
    ((await res.json()) as { habit: { reminderTimes: string[] } }).habit.reminderTimes,
  ).toEqual([time]);
  await expect(dialog).toBeHidden();

  await runReminderScan();
  const title = t.template.replace('{habit}', name);
  await page.goto(`/${locale}/notifications`);
  await expect(async () => {
    await page.reload();
    await expect(page.getByText(title)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  return t;
}

async function saveReminderSettings(page: Page, locale: Locale, t: Texts, shot: string) {
  await page.goto(`/${locale}/settings/notifications`);
  const section = page.locator('[data-reminder-settings]');
  await expect(section).toHaveAttribute('data-reminder-settings', 'off', { timeout: 20_000 });
  await section.getByRole('checkbox', { name: t.reminders.inactivity! }).check();
  await section.getByLabel(t.reminders.inactivityDays!).selectOption('5');
  await section.getByLabel(t.reminders.time!).fill('08:30');
  await section.getByRole('button', { name: t.reminders.save! }).click();
  await expect(page.getByText(t.saved).first()).toBeVisible();
  await page.reload();
  await expect(section).toHaveAttribute('data-reminder-settings', 'on', { timeout: 20_000 });
  await expect(section.getByLabel(t.reminders.time!)).toHaveValue('08:30');
  await expect(section.getByLabel(t.reminders.inactivityDays!)).toHaveValue('5');
  await expectTouchTargets(page, '[data-reminder-settings]');
  await section.scrollIntoViewIfNeeded();
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${shot}-settings.png`) });
}

test('/en desktop: a habit reminder time reaches the in-app centre; reminder settings save', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const t = await journey(page, 'en', 'en-desktop');
  await saveReminderSettings(page, 'en', t, 'en-desktop');
});

test('/fa 360 px phone: Persian RTL reminder editor, notification and settings', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 780 });
  const t = await journey(page, 'fa', 'fa-phone-360');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await saveReminderSettings(page, 'fa', t, 'fa-phone-360');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
