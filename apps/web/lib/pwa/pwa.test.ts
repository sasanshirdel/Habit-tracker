import { describe, expect, it, vi } from 'vitest';
import { colors } from '@habit/ui';
import {
  createPwaStore,
  installState,
  isIos,
  isStandalone,
  serviceWorkerMode,
  serviceWorkerUrl,
  type BeforeInstallPromptEvent,
} from './client';
import { MANIFEST_ID, buildManifest, manifestPath, startUrl } from './manifest';
import { offlinePath, renderOfflinePage } from './offline-page';
import { serviceWorkerVersion } from './version';

const copy = {
  name: 'Habit Tracker',
  shortName: 'Habits',
  description: 'Personal productivity',
  shortcutPlanner: 'Today',
  shortcutCapture: 'Capture',
};

describe('manifest (P8-01)', () => {
  it('is per locale: language, direction and start page of the locale', () => {
    const en = buildManifest('en', copy);
    const fa = buildManifest('fa', copy);
    expect([en.lang, en.dir, en.start_url]).toEqual(['en', 'ltr', '/en/overview']);
    expect([fa.lang, fa.dir, fa.start_url]).toEqual(['fa', 'rtl', '/fa/overview']);
    expect(startUrl('fa')).toBe('/fa/overview');
    expect(manifestPath('fa')).toBe('/fa/app.webmanifest');
  });

  it('is one installable app across locales: shared id and root scope, standalone', () => {
    for (const locale of ['en', 'fa'] as const) {
      const manifest = buildManifest(locale, copy);
      expect(manifest.id).toBe(MANIFEST_ID);
      expect(manifest.scope).toBe('/');
      expect(manifest.display).toBe('standalone');
      expect(manifest.start_url.startsWith(manifest.scope)).toBe(true);
    }
  });

  it('meets the install criteria: 192 and 512 icons, a maskable icon, names', () => {
    const manifest = buildManifest('en', copy);
    expect(manifest.name).toBe('Habit Tracker');
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    const sizes = manifest.icons.map((icon) => icon.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);
    for (const icon of manifest.icons) expect(icon.src.startsWith('/icons/')).toBe(true);
  });

  it('takes its colours from the design tokens', () => {
    const manifest = buildManifest('en', copy);
    expect(manifest.theme_color).toBe(colors.light.accent);
    expect(manifest.background_color).toBe(colors.light.background);
  });

  it('shortcuts stay inside the locale', () => {
    const urls = buildManifest('fa', copy).shortcuts.map((shortcut) => shortcut.url);
    expect(urls).toEqual(['/fa/planner', '/fa/inbox']);
  });
});

describe('offline page (P8-01)', () => {
  const text = { title: 'Offline <x>', heading: 'You’re offline', body: 'Body', retry: 'Retry' };

  it('is self-contained: one nonce’d style, no scripts, no external resources', () => {
    const page = renderOfflinePage('fa', text, 'bm9uY2Vub25jZW5vbmNl');
    expect(page).toContain('<html lang="fa" dir="rtl">');
    expect(page).toContain('<style nonce="bm9uY2Vub25jZW5vbmNl">');
    expect(page).not.toMatch(/<script|<link|src=|url\(/i);
    expect(page).toContain('data-offline-page="fa"');
    expect(page).toContain('<a href="">Retry</a>');
    expect(offlinePath('en')).toBe('/en/offline');
  });

  it('escapes its copy and the nonce', () => {
    const page = renderOfflinePage('en', text, '"><script>');
    expect(page).toContain('<title>Offline &lt;x&gt;</title>');
    expect(page).not.toContain('"><script>');
  });

  it('uses the light and dark token colours', () => {
    const page = renderOfflinePage('en', text, 'bm9uY2Vub25jZW5vbmNl');
    expect(page).toContain(colors.light.background);
    expect(page).toContain(colors.dark.background);
    expect(page).toContain('prefers-color-scheme:dark');
  });
});

describe('service worker registration (P8-01)', () => {
  it('registers only in production builds, unless the kill switch is set', () => {
    expect(serviceWorkerMode({ nodeEnv: 'production', disabled: undefined })).toBe('register');
    expect(serviceWorkerMode({ nodeEnv: 'production', disabled: '' })).toBe('register');
    expect(serviceWorkerMode({ nodeEnv: 'production', disabled: '1' })).toBe('unregister');
    expect(serviceWorkerMode({ nodeEnv: 'production', disabled: 'true' })).toBe('unregister');
    expect(serviceWorkerMode({ nodeEnv: 'development', disabled: undefined })).toBe('unregister');
    expect(serviceWorkerMode({ nodeEnv: 'test', disabled: undefined })).toBe('unregister');
  });

  it('versions the script URL with a safe version', () => {
    expect(serviceWorkerUrl('faf8f4c1a2b3')).toBe('/sw.js?v=faf8f4c1a2b3');
    expect(serviceWorkerUrl(undefined)).toBe('/sw.js?v=dev');
    expect(serviceWorkerUrl('../x?y')).toBe('/sw.js?v=dev');
  });

  it('the version: explicit, then the CI commit, then git, then dev', () => {
    const git = () => 'abcdef123456\n';
    expect(serviceWorkerVersion('.', { HABIT_SW_VERSION: 'r42' }, git)).toBe('r42');
    expect(serviceWorkerVersion('.', { GITHUB_SHA: '0123456789abcdef0123' }, git)).toBe(
      '0123456789ab',
    );
    expect(serviceWorkerVersion('.', {}, git)).toBe('abcdef123456');
    expect(
      serviceWorkerVersion('.', {}, () => {
        throw new Error('no git');
      }),
    ).toBe('dev');
  });
});

describe('install experience (P8-01)', () => {
  const media = (standalone: boolean) => ({
    matchMedia: (query: string) => ({
      matches: standalone && query === '(display-mode: standalone)',
    }),
    navigator: {},
  });

  it('detects an installed (standalone) app, including iOS home-screen mode', () => {
    expect(isStandalone(media(true))).toBe(true);
    expect(isStandalone(media(false))).toBe(false);
    expect(isStandalone({ ...media(false), navigator: { standalone: true } })).toBe(true);
  });

  it('detects iPhone, iPad and iPadOS', () => {
    expect(isIos({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })).toBe(
      true,
    );
    expect(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 })).toBe(
      true,
    );
    expect(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 0 })).toBe(
      false,
    );
    expect(isIos({ userAgent: 'Mozilla/5.0 (Linux; Android 15)' })).toBe(false);
  });

  it('decides what the Settings entry shows', () => {
    const base = { standalone: false, installed: false, promptAvailable: false, accepted: false };
    expect(installState({ ...base, ios: false, standalone: true, promptAvailable: true })).toBe(
      'hidden',
    );
    expect(installState({ ...base, ios: false, installed: true })).toBe('hidden');
    expect(installState({ ...base, ios: false, promptAvailable: true })).toBe('prompt');
    expect(installState({ ...base, ios: false, accepted: true })).toBe('accepted');
    expect(installState({ ...base, ios: true })).toBe('ios');
    expect(installState({ ...base, ios: false })).toBe('unavailable');
  });

  it('captures the prompt once, shows it once and remembers acceptance', async () => {
    const store = createPwaStore();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(await store.promptInstall()).toBe('unavailable');

    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(async () => undefined),
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    }) as BeforeInstallPromptEvent;
    store.capture(event);
    expect(event.defaultPrevented).toBe(true);
    expect(store.getSnapshot().prompt).toBe(event);

    expect(await store.promptInstall()).toBe('accepted');
    expect(event.prompt).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toEqual({ prompt: null, installed: false, accepted: true });
    expect(await store.promptInstall()).toBe('unavailable');

    store.markInstalled();
    expect(store.getSnapshot().installed).toBe(true);
    expect(listener).toHaveBeenCalled();
  });
});
