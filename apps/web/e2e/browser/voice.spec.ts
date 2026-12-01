import type { Page } from '@playwright/test';
import { SIGNED_OUT, type Locale } from './env';
import { expect, messages, test } from './fixtures';
import { signUpAndSignIn } from './habits-helpers';

/**
 * Dictation in a real browser (backlog P5-06, ADR-0054). Chromium in CI has no working speech
 * service, so each test that dictates installs a fake `window.SpeechRecognition` before the app's
 * scripts run (`addInitScript` goes through the DevTools protocol, so the CSP does not apply) and
 * drives it from the test: interim and final results, and the language it was started with. The
 * app's side is real: the one-time notice, the listening state, Escape, insertion at the cursor,
 * the capture save and the journal autosave, in en and fa. Without the API the mic button is not
 * shown and typing still works.
 */
test.use({
  storageState: SIGNED_OUT,
  expectedConsoleErrors: [/Failed to load resource: the server responded with a status of 401/],
});

type Strings = Record<string, string> & { consent: Record<string, string> };
const voice = (locale: Locale) => messages(locale).voice as unknown as Strings;
const capture = (locale: Locale) => messages(locale).capture as unknown as Record<string, string>;
const journal = (locale: Locale) =>
  messages(locale).journal as unknown as {
    editor: Record<string, string>;
    save: Record<string, string>;
  };

const SHOTS = process.env.VOICE_SHOTS;
const PHONE = { width: 360, height: 780 };

const FAKE_SPEECH = `
(() => {
  const speech = { instances: [], active: null };
  speech.say = (text, isFinal) => {
    const r = speech.active;
    if (!r || !r.onresult) return false;
    const result = [{ transcript: text }];
    result.isFinal = isFinal;
    r.onresult({ resultIndex: 0, results: [result] });
    // One utterance (continuous = false): the browser ends after a final result.
    if (isFinal) r.stop();
    return true;
  };
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = false;
      this.maxAlternatives = 0;
      this.onstart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      speech.instances.push(this);
    }
    start() {
      speech.active = this;
      setTimeout(() => this.onstart && this.onstart(), 0);
    }
    stop() {
      setTimeout(() => {
        if (speech.active === this) speech.active = null;
        if (this.onend) this.onend();
      }, 0);
    }
    abort() {
      this.stop();
    }
  }
  window.__speech = speech;
  window.SpeechRecognition = FakeSpeechRecognition;
})();
`;

async function installFakeSpeech(page: Page): Promise<void> {
  await page.addInitScript({ content: FAKE_SPEECH });
}

async function say(page: Page, text: string, isFinal = true): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        ([t, f]) =>
          (
            window as unknown as { __speech: { say: (t: string, f: boolean) => boolean } }
          ).__speech.say(t, f),
        [text, isFinal] as [string, boolean],
      ),
    )
    .toBe(true);
}

const lastLang = (page: Page) =>
  page.evaluate(() => {
    const s = (window as unknown as { __speech: { instances: { lang: string }[] } }).__speech;
    return s.instances.at(-1)?.lang ?? null;
  });

async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  const fixed = page.locator('[data-nav="bottom"], [data-capture-open="fab"]');
  if (fullPage) {
    await fixed.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = 'hidden')),
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(() => window.scrollY === 0);
  }
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
  if (fullPage) {
    await fixed.evaluateAll((els) =>
      els.forEach((el) => ((el as HTMLElement).style.visibility = '')),
    );
  }
}

const dialog = (page: Page, locale: Locale) =>
  page.getByRole('dialog', { name: capture(locale).title! });
const mic = (page: Page) => page.locator('[data-dictation-button]');

async function expectTouchTargets(page: Page, scope: string): Promise<void> {
  const small = await page.evaluate((scope) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(`${scope} button, ${scope} label`)) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;
      if (box.width < 43.5 || box.height < 43.5) out.push(`${el.textContent?.trim()}`);
    }
    return out;
  }, scope);
  expect(small, 'controls smaller than 44×44 px').toEqual([]);
}

test('/en desktop: dictate into quick capture — notice first, listening state, Escape, save', async ({
  page,
}) => {
  const v = voice('en');
  await installFakeSpeech(page);
  await signUpAndSignIn(page, 'en');
  await page.goto('/en/overview');
  await page.locator('[data-capture-open="header"]').click();
  const box = dialog(page, 'en').getByRole('textbox', { name: capture('en').textLabel! });
  await expect(box).toBeFocused();
  await page.keyboard.type('Call about the card');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));

  // The first press shows the notice; nothing listens until the user agrees.
  await mic(page).click();
  const notice = page.getByRole('region', { name: v.consent.title });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(v.consent.vendor!);
  expect(await lastLang(page)).toBeNull();
  await expectTouchTargets(page, '[data-dictation]');
  await notice.getByRole('button', { name: v.consent.accept }).click();

  await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-dictation-status]')).toContainText(v.listening!);
  expect(await lastLang(page)).toBe('en-US');
  await say(page, 'the bank', false);
  await expect(page.locator('[data-dictation-interim]')).toHaveText('the bank');
  await shot(page, 'capture-listening-en-desktop');
  await say(page, 'the bank');
  await expect(box).toHaveValue('Call the bank about the card');

  // The utterance is over: the session ends by itself.
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-dictation-status]')).toHaveText(v.stopped!);

  // Again (no notice: the choice is remembered); Escape stops and leaves the dialog open.
  await mic(page).click();
  await expect(notice).toBeHidden();
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog(page, 'en')).toBeVisible();
  await expect(box).toHaveValue('Call the bank about the card');

  // A third time at the end of the text.
  await box.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(el.value.length, el.value.length),
  );
  await mic(page).click();
  await say(page, 'today');
  await expect(box).toHaveValue('Call the bank about the card today');
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');

  await box.focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page, 'en')).toBeHidden();
  await page.goto('/en/inbox');
  await expect(page.locator('[data-capture-item]').first()).toContainText(
    'Call the bank about the card today',
  );
});

test('/fa: Persian dictation in capture and the journal editor (RTL, phone 360 px)', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const v = voice('fa');
  await installFakeSpeech(page);
  await signUpAndSignIn(page, 'fa');
  await page.goto('/fa/overview');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

  await page.locator('[data-capture-open="header"]').click();
  const box = dialog(page, 'fa').getByRole('textbox', { name: capture('fa').textLabel! });
  await expect(box).toBeFocused();
  await mic(page).click();
  const notice = page.getByRole('region', { name: v.consent.title });
  await expect(notice).toBeVisible();
  await shot(page, 'consent-fa-desktop');
  await notice.getByRole('button', { name: v.consent.accept }).click();
  expect(await lastLang(page)).toBe('fa-IR');
  await say(page, 'خرید ۲ کیلو سیب‌زمینی');
  await expect(box).toHaveValue('خرید ۲ کیلو سیب‌زمینی');
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
  await box.focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page, 'fa')).toBeHidden();

  // The journal editor on a phone: the notice is not shown again (remembered on this device).
  await page.setViewportSize(PHONE);
  await page.goto('/fa/journal');
  await page.locator('[data-journal-new]').click();
  const t = journal('fa');
  const body = page.getByLabel(t.editor.bodyLabel!, { exact: true });
  await body.fill('امروز');
  await mic(page).click();
  await expect(notice).toBeHidden();
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-dictation-status]')).toContainText(v.listening!);
  await say(page, 'ده دقیقه مدیتیشن کردم', false);
  await expect(page.locator('[data-dictation-interim]')).toBeVisible();
  await shot(page, 'journal-mic-fa-phone-360', true);
  await say(page, 'ده دقیقه مدیتیشن کردم');
  await expect(body).toHaveValue('امروز ده دقیقه مدیتیشن کردم');
  await expect(page.locator('[data-journal-editor]')).toHaveAttribute('data-save-state', 'saved', {
    timeout: 15_000,
  });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
  await expectTouchTargets(page, '[data-dictation]');
});

test('/en: without speech recognition the mic is not shown and typing still works', async ({
  page,
}) => {
  await signUpAndSignIn(page, 'en');
  // Headless Chromium may or may not expose the prefixed API: remove both to be sure.
  await page.addInitScript({
    content: 'delete window.SpeechRecognition; delete window.webkitSpeechRecognition;',
  });
  await page.goto('/en/journal');
  await page.locator('[data-journal-new]').click();
  await page.getByLabel(journal('en').editor.bodyLabel!, { exact: true }).fill('Typed by hand');
  await expect(mic(page)).toHaveCount(0);
  await page.locator('[data-capture-open="header"]').click();
  const box = dialog(page, 'en').getByRole('textbox', { name: capture('en').textLabel! });
  await page.keyboard.type('Typed note');
  await expect(box).toHaveValue('Typed note');
  await expect(mic(page)).toHaveCount(0);
  await shot(page, 'unsupported-en-desktop');
});

test('Permissions-Policy allows the microphone for this origin only', async ({ request }) => {
  const res = await request.get('/en');
  const policy = res.headers()['permissions-policy'] ?? '';
  expect(policy).toContain('microphone=(self)');
  expect(policy).toContain('camera=()');
});
