// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { AnchorHTMLAttributes } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { messages } from '@/lib/i18n/messages';
import { LANDING_MAIN_ID, LandingPage } from './landing-page';

/** Locale-aware links, reduced to plain anchors with the URL they would produce. */
vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({
    href,
    locale,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; locale?: string }) => (
    <a href={`/${locale ?? document.documentElement.lang}${href === '/' ? '' : href}`} {...props} />
  ),
}));

/** next/font only works inside the Next.js compiler. */
vi.mock('@/app/fonts/landing', () => ({
  geist: { variable: 'font-geist' },
  instrumentSerif: { variable: 'font-instrument-serif' },
}));

const TODAY = new Date(Date.UTC(2026, 2, 21, 12));

type MediaQueries = Record<string, boolean>;
let media: MediaQueries;

function stubMatchMedia() {
  window.matchMedia = ((query: string) => ({
    matches: media[query] ?? false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

class StubIntersectionObserver {
  static instances: StubIntersectionObserver[] = [];
  observed: Element[] = [];
  constructor(public callback: IntersectionObserverCallback) {
    StubIntersectionObserver.instances.push(this);
  }
  observe(element: Element) {
    this.observed.push(element);
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  media = {};
  stubMatchMedia();
  StubIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
  // jsdom has no WebGL: the scene must keep its CSS fallback.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head.querySelectorAll('style').forEach((style) => style.remove());
});

function renderLanding(locale: Locale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'fa' ? 'rtl' : 'ltr';
  const client = new QueryClient();
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <QueryClientProvider client={client}>
        <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
          <LandingPage locale={locale} theme="dark" today={TODAY} />
        </UiProvider>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

const stripTags = (message: string) => message.replace(/<\/?em>/g, '');

describe.each(['en', 'fa'] as const)('landing page (%s)', (locale) => {
  const t = messages[locale].home;

  it('renders the hero heading, sub-heading and the free early-access note', () => {
    renderLanding(locale);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(stripTags(t.heading));
    expect(screen.getByText(t.subheading)).toBeTruthy();
    expect(screen.getByText(t.freeNote)).toBeTruthy();
  });

  it('sends every call to action to the existing auth routes of this locale', () => {
    renderLanding(locale);
    const signUp = screen.getAllByRole('link', { name: new RegExp(t.signUp) });
    expect(signUp.length).toBeGreaterThanOrEqual(3);
    for (const link of signUp) expect(link.getAttribute('href')).toBe(`/${locale}/auth/sign-up`);
    const signIn = [
      ...screen.getAllByRole('link', { name: t.signIn }),
      screen.getByRole('link', { name: t.final.signIn }),
    ];
    for (const link of signIn) expect(link.getAttribute('href')).toBe(`/${locale}/auth/sign-in`);
    expect(screen.getByRole('link', { name: t.footer.status }).getAttribute('href')).toBe(
      `/${locale}/status`,
    );
  });

  it('links to the other language (once) and starts with a skip link to the main landmark', () => {
    renderLanding(locale);
    const other = locale === 'fa' ? 'en' : 'fa';
    const language = screen.getByRole('link', { name: messages[locale].language.switchTo });
    expect(language.getAttribute('href')).toBe(`/${other}`);
    expect(language.getAttribute('hreflang')).toBe(other);
    const skip = screen.getByRole('link', { name: messages[locale].shell.skipToContent });
    expect(skip.getAttribute('href')).toBe(`#${LANDING_MAIN_ID}`);
    expect(document.querySelector('a, button')).toBe(skip);
    expect(screen.getByRole('main').id).toBe(LANDING_MAIN_ID);
  });

  it('has the numbered sections, roadmap, FAQ and labelled sample data', () => {
    renderLanding(locale);
    for (const key of ['record', 'consistency', 'schedule', 'bilingual'] as const) {
      expect(screen.getByRole('region', { name: stripTags(t[key].title) })).toBeTruthy();
    }
    expect(screen.getAllByText(t.sampleData)).toHaveLength(4);
    expect(screen.getAllByText(t.roadmap.soon)).toHaveLength(6);
    const faq = screen.getByRole('region', { name: stripTags(t.faq.title) });
    expect(faq.querySelectorAll('details')).toHaveLength(6);
    // Section numbers use the locale's digits.
    expect(screen.getAllByText(locale === 'fa' ? '۰۱' : '01')).toHaveLength(1);
  });

  it('hides the duplicate marquee copy from assistive technology', () => {
    renderLanding(locale);
    const marquee = screen.getByRole('region', { name: t.marquee.label });
    const lists = marquee.querySelectorAll('ul');
    expect(lists).toHaveLength(2);
    expect(lists[0]?.getAttribute('aria-hidden')).toBeNull();
    expect(lists[1]?.getAttribute('aria-hidden')).toBe('true');
    expect(within(lists[0] as HTMLElement).getAllByRole('listitem')).toHaveLength(12);
  });

  it('shows today in the bilingual section with the locale digits', () => {
    renderLanding(locale);
    const time = document.querySelector('time');
    expect(time?.getAttribute('dateTime')).toBe('2026-03-21');
    expect(time?.textContent).toMatch(locale === 'fa' ? /۱۴۰۵/ : /March 21, 2026/);
  });

  it('makes no price or payment claims', () => {
    const { container } = renderLanding(locale);
    expect(container.textContent).not.toMatch(/[$€£]|\bper month\b|\/mo\b|pricing|تومان|ریال/i);
  });
});

describe('3D hero', () => {
  it('keeps the server-rendered CSS lattice when WebGL2 is unavailable', async () => {
    renderLanding('en');
    const scene = document.querySelector('.lp-scene');
    expect(scene?.getAttribute('aria-hidden')).toBe('true');
    expect(scene?.querySelectorAll('.lp-lattice__cell')).toHaveLength(42);
    await waitFor(() =>
      expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith(
        'webgl2',
        expect.anything(),
      ),
    );
    expect(scene?.getAttribute('data-scene')).toBe('css');
  });
});

describe('motion', () => {
  it('switches motion on, revealing what is already on screen and observing the rest', () => {
    renderLanding('en');
    const root = document.getElementById('landing');
    expect(root?.dataset.motion).toBe('on');
    const observer = StubIntersectionObserver.instances.find((o) => o.observed.length > 0);
    expect(observer).toBeTruthy();
    // jsdom reports every element at 0×0 inside the viewport, so they start visible; a later
    // intersection marks an element visible too.
    const target = document.createElement('div');
    target.setAttribute('data-reveal', '');
    root?.append(target);
    act(() => {
      observer?.callback(
        [{ isIntersecting: true, target } as unknown as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      );
    });
    expect(target.classList.contains('is-visible')).toBe(true);
  });

  it('with prefers-reduced-motion, everything is visible and nothing is observed', () => {
    media['(prefers-reduced-motion: reduce)'] = true;
    renderLanding('en');
    const root = document.getElementById('landing');
    expect(root?.dataset.motion).toBe('reduced');
    const reveals = Array.from(document.querySelectorAll('[data-reveal]'));
    expect(reveals.length).toBeGreaterThan(10);
    for (const element of reveals) expect(element.classList.contains('is-visible')).toBe(true);
    expect(StubIntersectionObserver.instances.every((o) => o.observed.length === 0)).toBe(true);
  });

  it('without IntersectionObserver, motion stays off and the page stays fully visible', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    renderLanding('fa');
    expect(document.getElementById('landing')?.dataset.motion).toBe('off');
    for (const element of document.querySelectorAll('[data-reveal]')) {
      expect(element.classList.contains('is-visible')).toBe(true);
    }
  });
});
