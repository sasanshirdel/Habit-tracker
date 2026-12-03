import { getTranslations } from 'next-intl/server';
import { parseLocale } from '@/lib/i18n/config';
import { renderOfflinePage } from '@/lib/pwa/offline-page';

/**
 * `GET /{locale}/offline` — the offline fallback page (P8-01, ADR-0067). The service worker
 * precaches it per locale and answers a failed navigation with it. Rendered per request so its one
 * `<style>` carries this response's CSP nonce (proxy.ts); the cached copy keeps the matching CSP
 * header. Not for HTTP caches (`no-store`).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ locale: string }> },
): Promise<Response> {
  const locale = parseLocale((await params).locale);
  if (!locale) return new Response('Not found', { status: 404 });
  const t = await getTranslations({ locale, namespace: 'offline' });
  const nonce = request.headers.get('x-nonce') ?? '';
  const html = renderOfflinePage(
    locale,
    { title: t('title'), heading: t('heading'), body: t('body'), retry: t('retry') },
    nonce,
  );
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
