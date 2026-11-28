import { directionOf, locales, viewports } from './env';
import { expect, messages, test } from './fixtures';

/**
 * The public landing page (ADR-0033) in a real browser: both locales render without console
 * errors or CSP violations (the automatic page guard), the skip link reaches the main landmark,
 * the marquee's duplicate copy is hidden from assistive technology, the 3D hero settles on a
 * scene (`css` fallback, `gl` loop or a `still` frame — never an empty box), and reduced motion
 * leaves every section visible and still.
 */
type Home = Record<string, unknown> & {
  heading: string;
  signUp: string;
  marquee: { label: string };
  sampleData: string;
};

const home = (locale: (typeof locales)[number]) => messages(locale).home as unknown as Home;

for (const locale of locales) {
  test.describe(`/${locale}`, () => {
    test.use({ viewport: viewports.desktop });

    test('renders the landing page with the 3D hero and calls to action', async ({ page }) => {
      const t = home(locale);
      await page.goto(`/${locale}`);
      await expect(page.locator('html')).toHaveAttribute('dir', directionOf[locale]);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        t.heading.replace(/<\/?em>/g, ''),
      );
      // The scene settles on something visible: never stays empty.
      const scene = page.locator('.lp-scene');
      await expect(scene).toHaveAttribute('data-scene', /^(css|gl|still)$/);
      await expect(page.locator('#landing')).toHaveAttribute('data-motion', 'on');
      const signUp = page.locator('[data-cta="sign-up"]');
      await expect(signUp).toHaveAttribute('href', `/${locale}/auth/sign-up`);
      await expect(page.locator('[data-cta="sign-in"]')).toHaveAttribute(
        'href',
        `/${locale}/auth/sign-in`,
      );
      await expect(page.getByText(t.sampleData)).toHaveCount(4);
    });

    test('the skip link is the first stop and moves focus to the main landmark', async ({
      page,
    }) => {
      await page.goto(`/${locale}`);
      await page.keyboard.press('Tab');
      const skip = page.getByRole('link', { name: messages(locale).shell!.skipToContent! });
      await expect(skip).toBeFocused();
      await expect(skip).toBeInViewport();
      await page.keyboard.press('Enter');
      await expect(page.locator('main')).toBeFocused();
    });

    test('the marquee duplicate is hidden from assistive technology', async ({ page }) => {
      await page.goto(`/${locale}`);
      const marquee = page.getByRole('region', { name: home(locale).marquee.label });
      await expect(marquee.locator('ul')).toHaveCount(2);
      await expect(marquee.locator('ul').nth(1)).toHaveAttribute('aria-hidden', 'true');
      await expect(marquee.getByRole('listitem')).toHaveCount(12);
    });

    test('sections reveal while scrolling down to the final call to action', async ({ page }) => {
      await page.goto(`/${locale}`);
      const ring = page.locator('.lp-consistency');
      await ring.scrollIntoViewIfNeeded();
      await expect(ring).toHaveClass(/is-visible/);
      await expect(page.locator('.lp-heat')).toHaveClass(/is-visible/);
      const final = page.locator('.lp-final__inner');
      await final.scrollIntoViewIfNeeded();
      await expect(final).toHaveClass(/is-visible/);
      await expect(final).toBeInViewport();
    });
  });
}

test.describe('reduced motion', () => {
  test.use({ viewport: viewports.desktop, reducedMotion: 'reduce' });

  test('everything is visible at once and the hero draws no loop', async ({ page }) => {
    await page.goto('/en');
    await expect(page.locator('#landing')).toHaveAttribute('data-motion', 'reduced');
    await expect(page.locator('.lp-scene')).toHaveAttribute('data-scene', /^(css|still)$/);
    const hidden = await page
      .locator('[data-reveal]')
      .evaluateAll(
        (elements) => elements.filter((e) => getComputedStyle(e).opacity !== '1').length,
      );
    expect(hidden).toBe(0);
    await expect(page.locator('.lp-marquee__list[data-duplicate]')).toBeHidden();
  });
});

test.describe('phone', () => {
  test.use({ viewport: viewports.phone });

  for (const locale of locales) {
    test(`/${locale} has no horizontal overflow`, async ({ page }) => {
      await page.goto(`/${locale}`);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await expect(page.getByRole('heading', { level: 1 })).toBeInViewport();
    });
  }
});
