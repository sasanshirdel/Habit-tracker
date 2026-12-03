/**
 * The web app manifest, one per locale (backlog P8-01, ADR-0067).
 *
 * `/{locale}/app.webmanifest` serves it (`app/[locale]/app.webmanifest/route.ts`); the locale
 * layout links the one of its locale, so an install from `/fa/…` gets the Persian name, `dir: rtl`
 * and the Persian start page, and one from `/en/…` the English ones. Both share one `id` and
 * scope `/`: it is one app whichever language it was installed in, and the language switcher
 * (which changes the path prefix) never leaves the installed window.
 *
 * Pure (no Next.js imports) so it is unit-tested; colours come from the design tokens.
 */
import { colors } from '@habit/ui';
import { getDirection, type Locale } from '@/lib/i18n/config';

/** The manifest's shared identity: one installed app across locales. */
export const MANIFEST_ID = '/';
export const MANIFEST_SCOPE = '/';

/** The page an installed app opens on: the signed-in app's home (the landing page is `/{locale}`). */
export function startUrl(locale: Locale): string {
  return `/${locale}/overview`;
}

export function manifestPath(locale: Locale): string {
  return `/${locale}/app.webmanifest`;
}

export interface ManifestCopy {
  /** Full product name (`meta.title`) — interim, the product name is an open decision. */
  name: string;
  shortName: string;
  description: string;
  shortcutPlanner: string;
  shortcutCapture: string;
}

export interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: 'any' | 'maskable';
}

export const MANIFEST_ICONS: readonly ManifestIcon[] = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
];

export function buildManifest(locale: Locale, copy: ManifestCopy) {
  const shortcutIcons = [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }];
  return {
    id: MANIFEST_ID,
    name: copy.name,
    short_name: copy.shortName,
    description: copy.description,
    lang: locale,
    dir: getDirection(locale),
    start_url: startUrl(locale),
    scope: MANIFEST_SCOPE,
    display: 'standalone',
    orientation: 'any',
    // The light theme's canvas and accent (ADR-0013): the splash screen and the title bar.
    background_color: colors.light.background,
    theme_color: colors.light.accent,
    categories: ['productivity', 'lifestyle'],
    icons: MANIFEST_ICONS.map((icon) => ({ ...icon })),
    shortcuts: [
      { name: copy.shortcutPlanner, url: `/${locale}/planner`, icons: shortcutIcons },
      { name: copy.shortcutCapture, url: `/${locale}/inbox`, icons: shortcutIcons },
    ],
  };
}

export type WebAppManifest = ReturnType<typeof buildManifest>;
