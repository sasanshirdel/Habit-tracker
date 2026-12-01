import type { Locator, Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, type Locale } from './env';
import { UNAUTHENTICATED_CONSOLE_ERROR, expect, test } from './fixtures';
import { addDays, apiToday, checkIn, createHabit, habits, signUpAndSignIn } from './habits-helpers';

/**
 * The phone habits layout in a real browser against the real API (backlog P3-08, ADR-0036), at
 * 360×740 and 390×844, in English (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian
 * digits): sign up → create a habit (full-screen dialog) → complete today on its card → enter a
 * count in the bottom sheet → swipe to the previous week (direction mirrored in RTL) → edit a past
 * day. Every step checks that the page never scrolls sideways; the screen's controls are at least
 * 44×44 px (WCAG 2.5.5) and the last card stays clear of the bottom bar.
 *
 * Expected console errors: the signed-out session check (401) before signing in.
 */
test.use({ storageState: SIGNED_OUT, expectedConsoleErrors: [UNAUTHENTICATED_CONSOLE_ERROR] });

const PHONES = [
  { name: '360', size: { width: 360, height: 740 } },
  { name: '390', size: { width: 390, height: 844 } },
] as const;
const MIN_TARGET = 44;

const card = (page: Page, name: string): Locator =>
  page.locator('[data-habit-card]').filter({ has: page.getByText(name, { exact: true }) });
const actionOf = (page: Page, name: string): Locator =>
  card(page, name).locator('[data-card-action]');

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

const CONTROLS =
  'button, a[href], select, textarea, [role="button"], input:not([type="radio"]):not([type="checkbox"]), label:has(> input[type="radio"]), label:has(> input[type="checkbox"])';

/** Every visible control of the habits screen (or of an open dialog) is at least 44×44 CSS px. */
async function expectTouchTargets(page: Page, scope = '[data-habits-view]'): Promise<void> {
  const small = await page.evaluate(
    ({ min, scope, selector }) => {
      const root = document.querySelector(scope);
      if (!root) return [`no ${scope}`];
      const controls = root.querySelectorAll<HTMLElement>(selector);
      const out: string[] = [];
      for (const el of controls) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue; // not rendered
        if (getComputedStyle(el).visibility === 'hidden') continue;
        // A native select's box is its wrapper's; inputs inside labels count by their own box.
        if (box.width < min - 0.5 || box.height < min - 0.5) {
          const name = el.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName;
          out.push(`${name}: ${Math.round(box.width)}×${Math.round(box.height)}`);
        }
      }
      return out;
    },
    { min: MIN_TARGET, scope, selector: CONTROLS },
  );
  expect(small, 'controls smaller than 44×44 px').toEqual([]);
}

/** A horizontal drag across the week strip (mouse pointer events, the same handler as touch). */
async function swipeStrip(page: Page, dx: number): Promise<void> {
  // From the top: the page may be scrolled (the phone `main` keeps room for the quick-capture
  // button, P5-04), and a strip under the sticky header would hand the gesture to the header.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => window.scrollY === 0);
  const box = (await page.locator('[data-week-strip]').boundingBox())!;
  const y = box.y + box.height / 2;
  const x = box.x + box.width / 2 - dx / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + 2, { steps: 4 });
  await page.mouse.move(x + dx, y + 4, { steps: 4 });
  await page.mouse.up();
}

for (const phone of PHONES) {
  for (const locale of ['en', 'fa'] as const) {
    test(`phone ${phone.name} · /${locale}: create → complete on a card → count → swipe to the previous week → edit a past day`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await page.setViewportSize(phone.size);
      const t = habits(locale);
      const names =
        locale === 'en'
          ? { read: 'Read 20 pages', water: 'Drink water', unit: 'glasses' }
          : { read: 'خواندن ۲۰ صفحه', water: 'نوشیدن آب', unit: 'لیوان' };

      await signUpAndSignIn(page, locale);
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale as Locale]);
      const view = page.locator('[data-habits-view]');
      await expect(view).toHaveAttribute('data-habits-view', 'cards');
      await expect(page.locator('[data-habit-matrix]')).toHaveCount(0);
      await expectNoPageOverflow(page);

      // Empty state → the create dialog, full screen on phones.
      await page.getByRole('button', { name: t.empty.action! }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('heading', { name: t.form.createTitle! })).toBeVisible();
      // (Polled: the dialog zooms in unless reduced motion is on.)
      await expect
        .poll(async () => (await dialog.boundingBox())?.width ?? 0)
        .toBeGreaterThanOrEqual(phone.size.width - 1);
      expect((await dialog.boundingBox())!.x).toBeLessThanOrEqual(1);
      await expectTouchTargets(page, '[role="dialog"]');

      const today = await apiToday(page);
      await createHabit(page, locale, { name: names.read, startsOn: addDays(today, -14) }, (n) =>
        card(page, n),
      );

      // Complete today: one tap on the card, optimistic, persisted.
      const readToday = actionOf(page, names.read);
      await expect(readToday).toHaveAttribute('data-date', today);
      await expect(readToday).toHaveAttribute('data-status', 'due');
      const answered = checkIn(page);
      await readToday.click();
      await expect(readToday).toHaveAttribute('data-status', 'completed');
      expect((await answered).status()).toBe(200);
      await expect(readToday).toHaveAttribute('aria-pressed', 'true');
      await expect(card(page, names.read).locator('[data-streak]')).toHaveAttribute(
        'data-streak',
        '1',
      );

      // A count habit from the New habit button beside the filter; 5 of 8 glasses in the bottom sheet.
      await page.getByRole('button', { name: t.newHabit, exact: true }).click();
      await createHabit(
        page,
        locale,
        {
          name: names.water,
          type: 'numeric',
          target: '8',
          unit: names.unit,
          startsOn: addDays(today, -14),
        },
        (n) => card(page, n),
      );
      const water = actionOf(page, names.water);
      await water.click();
      const sheet = page.getByRole('dialog');
      await expect(sheet).toHaveAttribute('data-value-sheet', '');
      await expect
        .poll(async () => {
          const box = await sheet.boundingBox();
          return box ? box.y + box.height : 0;
        })
        .toBeGreaterThanOrEqual(phone.size.height - 1);
      await expectTouchTargets(page, '[role="dialog"]');
      await sheet.getByRole('textbox').fill(locale === 'fa' ? '۵' : '5');
      const counted = checkIn(page);
      await sheet.getByRole('button', { name: t.editor.save! }).click();
      expect((await counted).status()).toBe(200);
      await expect(sheet).toBeHidden();
      await expect(water).toHaveAttribute('data-status', 'progress');
      await expect(water).toContainText(locale === 'fa' ? '۵' : '5');

      // Layout checks with two cards on screen.
      await expectNoPageOverflow(page);
      await expectTouchTargets(page);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const clear = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('[data-habit-card]')];
        const last = cards.at(-1)!.getBoundingClientRect();
        const nav = document.querySelector('[data-nav="bottom"]')!.getBoundingClientRect();
        return { last: last.bottom, nav: nav.top };
      });
      expect(clear.last).toBeLessThanOrEqual(clear.nav);

      // Swipe to the previous week: content follows the finger, so the direction mirrors in RTL.
      const range = page.locator('[data-week-range]');
      const thisWeek = (await range.getAttribute('data-week-range'))!;
      await swipeStrip(page, locale === 'fa' ? 160 : -160); // towards "next": nothing after this week
      await expect(range).toHaveAttribute('data-week-range', thisWeek);
      await swipeStrip(page, locale === 'fa' ? -160 : 160);
      await expect(range).toHaveAttribute('data-week-range', addDays(thisWeek, -7));
      if (locale === 'fa') {
        await expect(range).toContainText(/[۰-۹]/);
        await expect(page.locator('[data-week-strip]')).toContainText(/[۰-۹]/);
      }

      // The same weekday a week ago is selected; it was missed and can be edited.
      const pastDay = addDays(today, -7);
      const readPast = actionOf(page, names.read);
      await expect(readPast).toHaveAttribute('data-date', pastDay);
      await expect(readPast).toHaveAttribute('data-status', 'missed');
      const edited = checkIn(page);
      await readPast.click();
      expect((await edited).status()).toBe(200);
      await expect(readPast).toHaveAttribute('data-status', 'completed');

      // Another day from the strip; the buttons work as well as the swipe.
      const earlier = addDays(thisWeek, -7);
      await page.locator(`[data-strip-day="${earlier}"]`).click();
      await expect(page.locator(`[data-strip-day="${earlier}"]`)).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await page.getByRole('button', { name: t.week.next! }).click();
      await expect(range).toHaveAttribute('data-week-range', thisWeek);
      await expectNoPageOverflow(page);
      await expectTouchTargets(page);

      // Persisted: after a reload the past day is still completed.
      await page.reload();
      await page.getByRole('button', { name: t.week.previous! }).click();
      await expect(range).toHaveAttribute('data-week-range', addDays(thisWeek, -7));
      await page.locator(`[data-strip-day="${pastDay}"]`).click();
      await expect(actionOf(page, names.read)).toHaveAttribute('data-status', 'completed');
    });
  }
}
