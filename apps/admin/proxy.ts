import createIntlMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { routing } from './lib/i18n/routing';
import { apiOrigin, buildContentSecurityPolicy, createNonce } from './lib/security/headers';

const handleI18nRouting = createIntlMiddleware(routing);

/**
 * The one request proxy of the admin console (P10-06, ADR-0089), as in the web app: a fresh CSP
 * nonce per request (set on the request so Next.js puts it on its scripts, and on the response),
 * then locale routing for page navigations.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = createNonce();
  const csp = buildContentSecurityPolicy({
    nonce,
    isDev: process.env.NODE_ENV === 'development',
    connectSrc: apiOrigin(process.env.NEXT_PUBLIC_ADMIN_API_BASE_URL),
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = isLocalizedRequest(request)
    ? handleI18nRouting(new NextRequest(request.url, { headers: requestHeaders }))
    : NextResponse.next({ request: { headers: requestHeaders } });

  response.headers.set('Content-Security-Policy', csp);
  if (response.headers.has('location')) response.headers.append('Vary', 'Accept-Language, Cookie');
  return response;
}

/** Locale routing applies to page navigations only (GET/HEAD, no file extension, not `/api`). */
export function isLocalizedRequest(request: {
  method: string;
  nextUrl: { pathname: string };
}): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const { pathname } = request.nextUrl;
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  return !pathname.startsWith('/_next/') && !/\.[^/]*$/.test(pathname);
}

export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
