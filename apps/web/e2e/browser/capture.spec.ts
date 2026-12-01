import type { Page } from '@playwright/test';
import { E2E_API_BASE_URL, SIGNED_OUT, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Quick capture in a real browser against the real API (backlog P5-04, ADR-0052): capture from
 * several pages in at most two interactions — the keyboard shortcut (Alt+N or C) and the header
 * button on desktop, the floating button on a 360 px phone — then sort the inbox: make a task (it
 * shows up in Tasks), add to the journal (the entry exists and is found by search), discard with
 * undo. The shortcut never fires while typing. Persian: RTL inbox, `dir="auto"` text, 44 px
 * targets, no sideways scrolling, the floating button clear of the bottom bar.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 401/],
});

type CaptureMessages = Record<string, string>;
const capture = (locale: Locale) => messages(locale).capture as unknown as CaptureMessages;
const inbox = (locale: Locale) => messages(locale).inbox as unknown as CaptureMessages;

const SHOTS = process.env.CAPTURE_SHOTS;
const MIN_TARGET = 44;
const PHONE = { width: 360, height: 780 };

/** Screenshot with no toast; the fixed bottom bar and button are hidden (CSSOM, CSP) only when asked. */
async function shot(
  page: Page,
  name: string,
  options: { fullPage?: boolean; hideBar?: boolean } = {},
) {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  // Fixed elements are drawn at their viewport offset in the middle of a full-page capture.
  const bar = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  const hide = options.hideBar === true && (await bar.count()) > 0;
  if (hide) {
    await bar.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
    );
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => window.scrollY === 0);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: options.fullPage ?? true });
  if (hide) {
    await bar.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
    );
  }
}

const dialog = (page: Page, locale: Locale) =>
  page.getByRole('dialog', { name: capture(locale).title! });

/**
 * Captures `text` and counts the interactions: one to open (`opener`), then typing into the
 * focused box (not an interaction: the focus is already there) and one Enter to save.
 */
async function captureNote(
  page: Page,
  locale: Locale,
  opener: () => Promise<void>,
  text: string,
): Promise<void> {
  let interactions = 0;
  await opener();
  interactions += 1;
  const box = dialog(page, locale).getByRole('textbox', { name: capture(locale).textLabel! });
  await expect(box).toBeFocused();
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (i > 0) await page.keyboard.press('Shift+Enter');
    await page.keyboard.type(line);
  }
  await page.keyboard.press('Enter');
  interactions += 1;
  await expect(dialog(page, locale)).toBeHidden();
  await expect(
    page.locator('[data-slot="toast"]').filter({ hasText: capture(locale).saved! }),
  ).toBeVisible();
  expect(interactions, 'interactions to capture').toBeLessThanOrEqual(2);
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
        for (const el of root.querySelectorAll<HTMLElement>('button, a[href], textarea')) {
          const box = el.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) continue;
          if (box.width < min - 0.5 || box.height < min - 0.5) {
            out.push(`${el.textContent?.trim() ?? el.tagName}: ${box.width}×${box.height}`);
          }
        }
      }
      return out;
    },
    { min: MIN_TARGET, scope },
  );
  expect(small, 'controls smaller than 44×44 px').toEqual([]);
}

/** The captured note's card in the inbox. */
const item = (page: Page, text: string) =>
  page.locator('[data-capture-item]').filter({ hasText: text });

test.describe('quick capture · en desktop', () => {
  test('captures from any page in two interactions and sorts the inbox', async ({ page }) => {
    const ti = inbox('en');
    await signUpAndSignIn(page, 'en');
    const header = page.locator('[data-capture-open="header"]');

    // The shortcut from three pages (focus is on the page, not in a field).
    for (const [path, note] of [
      ['/en/overview', 'Kayak trip plans for the spring'],
      ['/en/tasks', 'Call the bank\nabout the new card'],
      ['/en/journal', 'Maybe later: repaint the hall'],
    ] as const) {
      await page.goto(path);
      await expect(header).toBeVisible();
      const key = path === '/en/tasks' ? 'c' : 'Alt+n';
      await captureNote(page, 'en', () => page.keyboard.press(key), note);
    }

    // Typing "c" in a field never opens the dialog.
    await page.getByRole('searchbox').first().fill('c');
    await page.getByRole('searchbox').first().press('c');
    await expect(dialog(page, 'en')).toBeHidden();

    // The header button; the dialog shown with a draft for the screenshot.
    await page.goto('/en/habits');
    await header.click();
    await expect(dialog(page, 'en')).toBeVisible();
    await page.keyboard.type('Book the dentist');
    await shot(page, 'dialog-en-desktop', { fullPage: false });
    await page.keyboard.press('Enter');
    await expect(dialog(page, 'en')).toBeHidden();
    await expect(header).toBeFocused();

    // The inbox: newest first, with the count on the header link.
    await page.locator('[data-capture-inbox-link=""]').click();
    await expect(page).toHaveURL('/en/inbox');
    await expect(page.locator('[data-capture-item]')).toHaveCount(4);
    await expect(page.locator('[data-capture-waiting]')).toHaveAttribute(
      'data-capture-waiting',
      '4',
    );
    await expect(page.locator('[data-capture-count]')).toHaveText('4');
    await expect(page.locator('[data-capture-item]').first()).toContainText('Book the dentist');
    await shot(page, 'inbox-en');

    // Make a task: the first line becomes the title.
    await item(page, 'Call the bank').getByRole('button', { name: ti.makeTask! }).click();
    await expect(page.locator('[data-capture-done="task"]')).toContainText('Call the bank');
    await expect(item(page, 'Call the bank')).toHaveCount(0);
    await page
      .locator('[data-capture-done="task"]')
      .getByRole('link', { name: ti.openTasks! })
      .click();
    await expect(page).toHaveURL('/en/tasks');
    await expect(page.getByText('Call the bank', { exact: true }).first()).toBeVisible();

    // Add to the journal: the entry exists and is found by search.
    await page.goto('/en/inbox');
    await item(page, 'Kayak trip').getByRole('button', { name: ti.addJournal! }).click();
    await expect(page.locator('[data-capture-done="journal"]')).toBeVisible();
    const found = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/journal/entries?q=kaya`, { credentials: 'include' });
      return ((await res.json()) as { data: { snippet: { text: string } }[] }).data;
    }, E2E_API_BASE_URL);
    expect(found).toHaveLength(1);
    expect(found[0]!.snippet.text).toContain('Kayak trip plans');
    await page
      .locator('[data-capture-done="journal"]')
      .getByRole('link', { name: ti.openEntry! })
      .click();
    await expect(page).toHaveURL(/\/en\/journal\?entry=/);
    await expect(page.locator('[data-journal-editor] textarea')).toHaveValue(
      'Kayak trip plans for the spring',
    );

    // Discard, undo, discard again.
    await page.goto('/en/inbox');
    await item(page, 'repaint the hall').getByRole('button', { name: ti.discard! }).click();
    await expect(item(page, 'repaint the hall')).toHaveCount(0);
    await page.getByRole('button', { name: ti.undo! }).click();
    await expect(item(page, 'repaint the hall')).toHaveCount(1);
    await expect(page.locator('[data-capture-announce]')).toHaveText(ti.restored!);
    await item(page, 'repaint the hall').getByRole('button', { name: ti.discard! }).click();
    await expect(page.locator('[data-capture-item]')).toHaveCount(1);
    await expect(page.locator('[data-capture-waiting]')).toHaveAttribute(
      'data-capture-waiting',
      '1',
    );
  });
});

test.describe('quick capture · fa phone 360 px', () => {
  test.use({ viewport: PHONE });

  test('the floating button captures in two taps; the inbox is RTL', async ({ page }) => {
    const ti = inbox('fa');
    await signUpAndSignIn(page, 'fa');
    const fab = page.locator('[data-capture-open="fab"]');

    await page.goto('/fa/overview');
    await expect(fab).toBeVisible();
    await expect(page.locator('[data-capture-open="header"]')).toBeHidden();
    // Clear of the bottom bar, at the inline end (the left in RTL), 44 px or more.
    const [fabBox, barBox] = await Promise.all([
      fab.boundingBox(),
      page.locator('[data-nav="bottom"]').boundingBox(),
    ]);
    expect(fabBox!.y + fabBox!.height).toBeLessThanOrEqual(barBox!.y);
    expect(fabBox!.x).toBeLessThan(PHONE.width / 2);
    expect(fabBox!.width).toBeGreaterThanOrEqual(MIN_TARGET);
    await shot(page, 'phone-fab-fa', { fullPage: false });

    await captureNote(page, 'fa', () => fab.click(), 'خرید نان و شیر');

    await page.goto('/fa/tasks');
    await fab.click();
    await expect(dialog(page, 'fa')).toBeVisible();
    await page.keyboard.type('تماس با بانک');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('دربارهٔ کارت');
    await shot(page, 'phone-dialog-fa', { fullPage: false });
    await page.keyboard.press('Enter');
    await expect(dialog(page, 'fa')).toBeHidden();

    await page.goto('/fa/inbox');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('[data-capture-item]')).toHaveCount(2);
    const text = page.locator('[data-capture-item] p[dir="auto"]').first();
    await expect(text).toContainText('تماس با بانک');
    await expect(page.getByRole('button', { name: ti.makeTask! }).first()).toBeVisible();
    await expectNoPageOverflow(page);
    await expectTouchTargets(page, '[data-capture-inbox]');
    await shot(page, 'inbox-fa', { hideBar: true });

    // Make a task from the phone.
    await item(page, 'خرید نان').getByRole('button', { name: ti.makeTask! }).click();
    await expect(page.locator('[data-capture-done="task"]')).toBeVisible();
    await expect(page.locator('[data-capture-item]')).toHaveCount(1);
  });
});
