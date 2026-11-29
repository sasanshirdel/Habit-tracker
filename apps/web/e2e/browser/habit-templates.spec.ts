import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, messages, test } from './fixtures';
import { habits, signUpAndSignIn } from './habits-helpers';

/**
 * Habit templates and guided onboarding in a real browser against the real API (backlog P3-10,
 * ADR-0038): a new user answers the questionnaire, reviews the starter routine and adds it — the
 * habits appear in the matrix, filed under their categories (en LTR, fa RTL); a user who skips
 * onboarding opens the library, filters, customises a template and adds it; and the library and
 * onboarding at 360 px (no sideways scroll, 44 px targets).
 *
 * Expected console errors: the signed-out session check (401) before signing in.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

type OnboardingMessages = {
  title: string;
  next: string;
  skip: string;
  budget: Record<string, string>;
  time: Record<string, string>;
};
type TemplatesMessages = Record<string, string>;
const onboardingOf = (locale: 'en' | 'fa') =>
  (messages(locale).habits as unknown as { onboarding: OnboardingMessages }).onboarding;
const templatesOf = (locale: 'en' | 'fa') =>
  (messages(locale).habits as unknown as { templates: TemplatesMessages }).templates;

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/**
 * Visible buttons, text inputs and option labels inside `scope` are at least 44×44 CSS px. Polled:
 * the library dialog zooms in (scale < 1 while animating) unless reduced motion is on.
 */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  const smallControls = () =>
    page.evaluate((selector) => {
      const root = document.querySelector(selector);
      if (!root) return ['missing scope'];
      return [
        ...root.querySelectorAll<HTMLElement>('button, input[type="search"], label:has(> input)'),
      ]
        .filter((el) => el.offsetParent !== null && !el.closest('.sr-only'))
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width < 44 - 0.5 || r.height < 44 - 0.5)
        .map(({ el, r }) => `${el.tagName} "${el.textContent?.trim()}" ${r.width}×${r.height}`);
    }, scope);
  await expect.poll(smallControls, { message: 'controls under 44 px' }).toEqual([]);
}

const FOCUS = { en: ['Fitness', 'Learning'], fa: ['تناسب اندام', 'یادگیری'] } as const;

for (const locale of ['en', 'fa'] as const) {
  test(`desktop · /${locale}: new user → onboarding → focus → review starter routine → create → matrix`, async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(viewports.desktop);
    const o = onboardingOf(locale);
    await signUpAndSignIn(page, locale, { keepOnboarding: true });
    await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
    const section = page.locator('[data-onboarding]');
    await expect(section).toHaveAttribute('data-onboarding', 'focus');
    await expect(section.getByRole('button', { name: o.next })).toBeDisabled();
    for (const area of FOCUS[locale]) await section.getByRole('checkbox', { name: area }).check();
    await section.getByRole('button', { name: o.next }).click();
    await section.locator('[data-onboarding-budget="moderate"]').check();
    await section.getByRole('button', { name: o.next }).click();
    await section.getByRole('radio', { name: o.time.morning! }).check();
    // Keyboard works too: Next is a regular button.
    await section.getByRole('button', { name: o.next }).focus();
    await page.keyboard.press('Enter');
    await expect(section).toHaveAttribute('data-onboarding', 'review');
    const proposals = section.locator('[data-onboarding-proposal]');
    await expect(proposals).toHaveCount(4);
    const names = await proposals
      .locator('input[type="text"], input:not([type])')
      .evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value));
    // Untick the last proposal; add the other three.
    await proposals.nth(3).getByRole('checkbox').uncheck();
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/habits/from-templates') && r.request().method() === 'POST',
    );
    await section.locator('[data-onboarding-create]').click();
    expect((await created).status()).toBe(201);
    // The habits appear in the matrix, in order, and onboarding is gone for good.
    const matrix = page.locator('[data-habit-matrix]');
    await expect(matrix).toBeVisible();
    for (const name of names.slice(0, 3)) {
      await expect(matrix.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(matrix.getByText(names[3]!, { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-onboarding]')).toHaveCount(0);
    // Categories were created by name: the filter offers them.
    const filter = page.locator('#habit-category-filter');
    for (const area of FOCUS[locale]) {
      await expect(filter.locator('option', { hasText: area })).toHaveCount(1);
    }
    await page.reload();
    await expect(page.locator('[data-habit-matrix]')).toBeVisible();
    await expect(page.locator('[data-onboarding]')).toHaveCount(0);
  });
}

test('desktop · /en: skip onboarding → library → filter → customise a template → add', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize(viewports.desktop);
  const t = habits('en');
  const tpl = templatesOf('en');
  await signUpAndSignIn(page, 'en'); // skips onboarding
  await expect(page.getByRole('heading', { name: t.empty.title! })).toBeVisible();
  await page.locator('[data-browse-templates]').first().click();
  const library = page.locator('[data-template-library]');
  await expect(library.getByRole('heading', { name: tpl.title! })).toBeVisible();
  await library.locator('[data-template-category="health"]').click();
  await expect(library.locator('[data-template-category="health"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await library.getByRole('searchbox').fill('water');
  await library.locator('[data-template-id="health.drink-water"]').click();
  const dialog = page.locator('[data-habit-dialog]');
  await expect(dialog.getByRole('heading', { name: t.form.templateTitle! })).toBeVisible();
  await expect(dialog.getByLabel(t.form.name!, { exact: true })).toHaveValue('Drink water');
  await dialog.getByLabel(t.form.name!, { exact: true }).fill('Drink more water');
  await dialog.getByLabel(t.form.target!, { exact: true }).fill('10');
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/habits/from-templates') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: t.form.create! }).click();
  expect((await created).status()).toBe(201);
  const matrix = page.locator('[data-habit-matrix]');
  await expect(matrix.getByText('Drink more water', { exact: true })).toBeVisible();
  await expect(page.locator('#habit-category-filter option', { hasText: 'Health' })).toHaveCount(1);
});

test('phone 360 · /fa: onboarding and the library fit without sideways scroll', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 360, height: 780 });
  const o = onboardingOf('fa');
  await signUpAndSignIn(page, 'fa', { keepOnboarding: true });
  const section = page.locator('[data-onboarding]');
  await expect(section).toBeVisible();
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-onboarding]');
  await section.getByRole('button', { name: o.skip }).click();
  await page.locator('[data-browse-templates]').first().click();
  const library = page.locator('[data-template-library]');
  await expect(library).toBeVisible();
  await expect(library.locator('[data-template-id]').first()).toBeVisible();
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-template-library]');
});
