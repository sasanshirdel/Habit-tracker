import type { Locator, Page } from '@playwright/test';
import { E2E_API_BASE_URL, type Locale } from './env';
import { expect, messages } from './fixtures';

/**
 * Shared steps of the habit journeys (P3-07 matrix, P3-08 phone layout): signing a fresh account
 * up and in through the UI, the API's today, check-in responses and the create dialog.
 */

export type HabitsMessages = {
  newHabit: string;
  empty: Record<string, string>;
  week: Record<string, string>;
  status: Record<string, string>;
  editor: Record<string, string>;
  row: Record<string, string>;
  archived: Record<string, string>;
  mobile: Record<string, string>;
  form: Record<string, string> & { errors: Record<string, string> };
};
export const habits = (locale: Locale) => messages(locale).habits as unknown as HabitsMessages;
const auth = (locale: Locale) =>
  messages(locale).auth as unknown as Record<string, Record<string, string>>;

export const PASSWORD = 'habit matrix pass phrase';
export const uniqueEmail = (tag: string) =>
  `browser.habits.${tag}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.test`;

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Signs a fresh account up and in. A new account lands on the onboarding questionnaire (P3-10);
 * unless `keepOnboarding`, it is skipped so the journey starts from the empty habits screen.
 */
export async function signUpAndSignIn(
  page: Page,
  locale: Locale,
  options: { keepOnboarding?: boolean } = {},
): Promise<void> {
  const t = auth(locale);
  const email = uniqueEmail(locale);
  await page.goto(`/${locale}/auth/sign-up?next=%2Fhabits`);
  await page.getByLabel(t.fields!.email!).fill(email);
  await page.getByLabel(t.fields!.password!, { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: t.signUp!.submit! }).click();
  await page.getByRole('link', { name: t.signUp!.acceptedAction! }).click();
  await page.getByLabel(t.fields!.email!).fill(email);
  await page.getByLabel(t.fields!.password!, { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: t.signIn!.submit! }).click();
  await expect(page).toHaveURL(`/${locale}/habits`);
  if (!options.keepOnboarding) {
    const onboarding = messages(locale).habits as unknown as {
      onboarding: { skip: string };
    };
    await page.getByRole('button', { name: onboarding.onboarding.skip }).click();
  }
}

/** The user's today, as the API computes it (profile time zone). */
export async function apiToday(page: Page): Promise<string> {
  return page.evaluate(
    async (api) =>
      (
        (await (await fetch(`${api}/habits/week`, { credentials: 'include' })).json()) as {
          today: string;
        }
      ).today,
    E2E_API_BASE_URL,
  );
}

export function checkIn(page: Page) {
  return page.waitForResponse(
    (r) => r.url().endsWith('/check-ins') && r.request().method() === 'POST',
  );
}

/** Fills and submits the create dialog; `shown` is where the new habit appears afterwards. */
export async function createHabit(
  page: Page,
  locale: Locale,
  fields: { name: string; type?: string; target?: string; unit?: string; startsOn: string },
  shown: (name: string) => Locator,
) {
  const t = habits(locale).form;
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t.name!, { exact: true }).fill(fields.name);
  if (fields.type) await dialog.getByLabel(t.type!, { exact: true }).selectOption(fields.type);
  if (fields.target) await dialog.getByLabel(t.target!, { exact: true }).fill(fields.target);
  if (fields.unit) await dialog.getByLabel(t.unitOptional!, { exact: true }).fill(fields.unit);
  await dialog.getByLabel(t.startsOn!, { exact: true }).fill(fields.startsOn);
  const created = page.waitForResponse(
    (r) => r.url() === `${E2E_API_BASE_URL}/habits` && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: t.create! }).click();
  expect((await created).status()).toBe(201);
  await expect(dialog).toBeHidden();
  await expect(shown(fields.name)).toBeVisible();
}
