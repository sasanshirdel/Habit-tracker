import { getTranslations } from 'next-intl/server';
import { locales, parseLocale } from '@/lib/i18n/config';
import { buildManifest } from '@/lib/pwa/manifest';

/** Both manifests are static: rendered at build time, one per locale (P8-01, ADR-0067). */
export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

/** `GET /{locale}/app.webmanifest` — the localized web app manifest. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ locale: string }> },
): Promise<Response> {
  const locale = parseLocale((await params).locale);
  if (!locale) return new Response('Not found', { status: 404 });
  const [meta, pwa] = await Promise.all([
    getTranslations({ locale, namespace: 'meta' }),
    getTranslations({ locale, namespace: 'pwa' }),
  ]);
  const manifest = buildManifest(locale, {
    name: meta('title'),
    shortName: pwa('shortName'),
    description: meta('description'),
    shortcutPlanner: pwa('shortcutPlanner'),
    shortcutCapture: pwa('shortcutCapture'),
  });
  return new Response(JSON.stringify(manifest), {
    headers: {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
    },
  });
}
