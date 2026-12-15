import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, directionOf, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { assignPlanByEmail } from './plans';

/**
 * The customer billing page in a real browser against the real API (backlog P9-08 part 2,
 * ADR-0100), with the suite's payment configuration: **no provider** (`PAYMENTS_PROVIDER` unset =
 * `none`) and the seeded catalog whose paid prices are hidden placeholders — so no gateway is ever
 * called. Covers: Settings → Plan and billing, the free plan, the "not on sale" state, an empty
 * history, a forged `?payment=succeeded` return that shows **no** success (the API has no
 * payment), and a plan given by an operator (open-ended Pro: nothing to cancel or renew).
 * English (LTR) and Persian (RTL). The sandbox purchase journeys (PRD §12, 12–14) need an
 * offered price and a mock gateway in this suite — recorded in ROADMAP decision #90.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

const PASSWORD = 'billing pass phrase 2026';
type Tree = Record<string, unknown>;
function m(locale: Locale, path: string): string {
  let node: unknown = messages(locale) as unknown as Tree;
  for (const part of path.split('.')) node = (node as Tree)[part];
  if (typeof node !== 'string') throw new Error(`no message ${path}`);
  return node;
}
const uniqueEmail = (locale: Locale) =>
  `browser.billing.${locale}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.test`;

async function registerAndSignIn(page: Page, locale: Locale): Promise<string> {
  const email = uniqueEmail(locale);
  await page.goto(`/${locale}/auth/sign-in`);
  const status = await page.evaluate(
    async ({ api, email, password, locale }) =>
      (
        await fetch(`${api}/auth/register`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password, locale, timezone: 'Asia/Tehran' }),
        })
      ).status,
    { api: E2E_API_BASE_URL, email, password: PASSWORD, locale },
  );
  expect(status).toBe(202);
  await page.getByLabel(m(locale, 'auth.fields.email')).fill(email);
  await page.getByLabel(m(locale, 'auth.fields.password'), { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: m(locale, 'auth.signIn.submit') }).click();
  await expect(page).toHaveURL(`/${locale}/overview`);
  return email;
}

for (const locale of ['en', 'fa'] as const) {
  test(`/${locale}: plan and billing — free, not on sale, forged return, operator-granted Pro`, async ({
    page,
  }) => {
    const email = await registerAndSignIn(page, locale);

    // Settings → Plan and billing.
    await page.goto(`/${locale}/settings`);
    await page.getByRole('link', { name: new RegExp(m(locale, 'settings.billing.title')) }).click();
    await expect(page).toHaveURL(`/${locale}/settings/billing`);
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      m(locale, 'settings.billing.title'),
    );
    await expect(page.locator('[data-billing-current="none"]')).toBeVisible();
    await expect(page.getByText(m(locale, 'settings.billing.plans.emptyTitle'))).toBeVisible();
    await expect(page.getByText(m(locale, 'settings.billing.history.emptyTitle'))).toBeVisible();
    await expect(
      page.getByRole('button', { name: m(locale, 'settings.billing.plans.pay') }),
    ).toHaveCount(0);

    // A forged return address never shows success: the API has no payment for this user.
    await page.goto(`/${locale}/settings/billing?payment=succeeded`);
    await expect(page.locator('[data-billing-return="unknown"]')).toBeVisible();
    await expect(page.getByText(m(locale, 'settings.billing.return.succeeded'))).toHaveCount(0);
    await page.getByRole('button', { name: m(locale, 'settings.billing.return.dismiss') }).click();
    await expect(page).toHaveURL(`/${locale}/settings/billing`);

    // An operator gives Pro without an end date: shown as active, nothing to cancel or renew.
    await assignPlanByEmail(email);
    await page.reload();
    await expect(page.locator('[data-billing-current="active"]')).toBeVisible();
    await expect(page.locator('[data-billing-plan="pro"]')).toBeVisible();
    await expect(page.getByText(m(locale, 'settings.billing.current.openEnded'))).toBeVisible();
    await expect(
      page.getByRole('button', { name: m(locale, 'settings.billing.actions.cancel') }),
    ).toHaveCount(0);
  });
}
