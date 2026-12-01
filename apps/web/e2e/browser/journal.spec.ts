import type { Page } from '@playwright/test';
import { SIGNED_OUT, directionOf, viewports, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { apiToday, signUpAndSignIn } from './habits-helpers';

/**
 * The journal in a real browser against the real API (backlog P5-03, ADR-0051): write an entry
 * with tags and a mood (autosaved), find it by search (highlighted) and through the month
 * calendar, in English (LTR, Gregorian) and Persian (RTL, Solar Hijri, Persian digits) — the
 * Persian entry found with the Arabic ي spelling; an edit made in a second tab is refused as a
 * conflict and kept on purpose; and the phone at 360 px.
 */
test.use({
  storageState: SIGNED_OUT,
  // One pattern: an array option of two would be read as [value, fixture options]. 401 = the
  // signed-out session check; 409 = the stale tab's refused save (the conflict test).
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 40[19]/],
});

type JournalMessages = {
  new: string;
  search: Record<string, string>;
  empty: Record<string, string>;
  editor: Record<string, string>;
  conflict: Record<string, string>;
  mood: { levels: Record<string, string> };
};
const text = (locale: Locale) => messages(locale).journal as unknown as JournalMessages;

const SHOTS = process.env.JOURNAL_SHOTS;
const MIN_TARGET = 44;

/** Screenshot with the fixed bottom bar hidden (through the CSSOM: CSP) and no toast. */
async function shot(page: Page, name: string, fullPage = true): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
  const bar = page.locator('[data-nav="bottom"]');
  const hasBar = (await bar.count()) > 0;
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'));
  // From the top, so the sticky header is not drawn over the middle of a full-page capture.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => window.scrollY === 0);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
  if (hasBar) await bar.evaluate((el: HTMLElement) => (el.style.visibility = ''));
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
}

/** Every visible control in `scope` is at least 44 px high (and wide, for buttons). */
async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  const small = await page.evaluate(
    ({ min, scope }) => {
      const out: string[] = [];
      for (const root of document.querySelectorAll(scope)) {
        for (const el of root.querySelectorAll<HTMLElement>('button, a[href], select, input')) {
          const box = el.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) continue;
          if (box.width < min - 0.5 || box.height < min - 0.5) {
            out.push(
              `${el.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName}: ${Math.round(box.width)}×${Math.round(box.height)}`,
            );
          }
        }
      }
      return out;
    },
    { min: MIN_TARGET, scope },
  );
  expect(small, 'controls smaller than 44×44 px').toEqual([]);
}

const editor = (page: Page) => page.locator('[data-journal-editor]');

/** Writes a new entry through the editor and waits for the autosave. */
async function writeEntry(
  page: Page,
  locale: Locale,
  entry: { title: string; body: string; tags: string[]; mood: number },
  screenshot?: string,
): Promise<void> {
  const t = text(locale);
  await page.locator('[data-journal-new]').click();
  await expect(page.getByRole('heading', { name: t.editor.newTitle })).toBeVisible();
  await page.getByLabel(t.editor.titleLabel!).fill(entry.title);
  await page.getByLabel(t.editor.bodyLabel!, { exact: true }).fill(entry.body);
  const tagInput = page.getByRole('combobox', { name: t.editor.tags, exact: true });
  for (const tag of entry.tags) {
    await tagInput.fill(tag);
    await tagInput.press('Enter');
  }
  await page.locator(`[data-mood="${entry.mood}"]`).click();
  await expect(editor(page)).toHaveAttribute('data-save-state', 'saved', { timeout: 15_000 });
  await expect(editor(page)).not.toHaveAttribute('data-entry-id', '');
  // Everything typed is in the saved version (later changes saved too).
  await expect(page.locator('[data-save-status]')).toHaveText(
    (messages(locale).journal as unknown as { save: Record<string, string> }).save.saved!,
    { timeout: 15_000 },
  );
  if (screenshot) await shot(page, screenshot);
  await page.locator('[data-journal-done]').click();
  await expect(page.locator('[data-journal-list]')).toBeVisible();
}

test('/en: write an entry with tags, find it by search, tag and the calendar', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const t = text('en');
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/journal');
  await expect(page.getByRole('heading', { name: t.empty.title })).toBeVisible();
  const today = await apiToday(page);

  await writeEntry(
    page,
    'en',
    {
      title: 'Morning run',
      body: 'Running along the river before work.\nFelt calm all day.',
      tags: ['Running', 'Health'],
      mood: 4,
    },
    'journal-en-editor-desktop',
  );
  await writeEntry(page, 'en', { title: 'Reading', body: 'Finished a novel.', tags: [], mood: 3 });
  const cards = page.locator('[data-journal-list] [data-entry]');
  await expect(cards).toHaveCount(2);
  await expect(cards.filter({ hasText: 'Morning run' })).toContainText('#Health');

  // Stemming-free prefix search, highlighted.
  await page.getByLabel(t.search.label!).fill('runn calm');
  await expect(page).toHaveURL(/\?q=runn\+calm$/);
  await expect(cards).toHaveCount(1);
  await expect(cards.first().locator('[data-match]').first()).toHaveText('Runn');

  // Tag filter.
  await page.getByLabel(t.search.label!).fill('');
  await expect(cards).toHaveCount(2);
  await page.getByRole('combobox', { name: 'Tag', exact: true }).selectOption({ label: 'Health' });
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('Morning run');
  await page.getByRole('button', { name: 'Clear filters' }).click();

  // The calendar marks today with both entries; choosing it lists them.
  const day = page.locator(`[data-journal-calendar] button[data-date="${today}"]`);
  await expect(day).toHaveAttribute('data-count', '2');
  await day.click();
  await expect(page.locator(`[data-journal-day-filter="${today}"]`)).toBeVisible();
  await expect(cards).toHaveCount(2);
  await shot(page, 'journal-en-calendar-desktop');

  // Reopen an entry: the saved text is there.
  await cards.filter({ hasText: 'Reading' }).click();
  await expect(page.getByLabel(t.editor.bodyLabel!, { exact: true })).toHaveValue(
    'Finished a novel.',
  );
});

test('/fa: a Persian entry is found with the Arabic ي spelling, RTL, and the phone at 360 px', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const t = text('fa');
  await signUpAndSignIn(page, 'fa');
  await page.goto('/fa/journal');
  await expect(page.locator('html')).toHaveAttribute('dir', directionOf.fa);
  await writeEntry(page, 'fa', {
    title: 'کتاب‌خوانی',
    body: 'امروز با علی به کتاب‌خانه رفتم و سال ۱۴۰۵ را مرور کردم.',
    tags: ['کتاب'],
    mood: 5,
  });

  // Arabic yeh (ي) and kaf (ك) in the query find Persian ی / ک in the entry.
  await page.getByLabel(t.search.label!).fill('علي كتابخانه');
  const cards = page.locator('[data-journal-list] [data-entry]');
  await expect(cards).toHaveCount(1);
  await expect(cards.first().locator('[data-snippet] [data-match]')).toHaveText([
    'علی',
    'کتاب‌خانه',
  ]);
  await expect(page.locator('[data-journal-calendar] h2')).not.toHaveText(/[0-9]/);
  await shot(page, 'journal-fa-search-desktop');

  // Persian digits in the query match too.
  await page.getByLabel(t.search.label!).fill('۱۴۰۵');
  await expect(cards).toHaveCount(1);

  await page.setViewportSize({ width: 360, height: 740 });
  await page.getByLabel(t.search.label!).fill('');
  await expect(cards).toHaveCount(1);
  await expectNoPageOverflow(page);
  await expectTouchTargets(
    page,
    '[data-journal-calendar], [data-journal-list], [data-journal-new]',
  );
  await shot(page, 'journal-fa-phone-360', false);
  await cards.first().click();
  await expect(editor(page)).toBeVisible();
  await expectNoPageOverflow(page);
  await expectTouchTargets(page, '[data-journal-editor]');
});

test('/en: an edit from a second tab is refused as a conflict, then kept on purpose', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(viewports.desktop);
  const t = text('en');
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/journal');
  await writeEntry(page, 'en', { title: 'Plans', body: 'First draft', tags: [], mood: 3 });
  await page.locator('[data-journal-list] [data-entry]').first().click();
  const body = page.getByLabel(t.editor.bodyLabel!, { exact: true });
  await expect(body).toHaveValue('First draft');

  // Another tab edits the same entry first.
  const other = await context.newPage();
  await other.goto(page.url());
  const otherBody = other.getByLabel(t.editor.bodyLabel!, { exact: true });
  await expect(otherBody).toHaveValue('First draft');
  await otherBody.fill('Edited in the other tab');
  await expect(other.locator('[data-journal-editor]')).toHaveAttribute('data-save-state', 'saved', {
    timeout: 15_000,
  });

  // This (stale) tab's save is refused; nothing is overwritten silently.
  await body.fill('Edited here');
  await expect(page.locator('[data-journal-conflict]')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: t.conflict.keepMine }).click();
  await expect(editor(page)).toHaveAttribute('data-save-state', 'saved', { timeout: 15_000 });
  await other.reload();
  await expect(otherBody).toHaveValue('Edited here');
  await other.close();
});
