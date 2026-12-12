import { describe, expect, inject, it } from 'vitest';

/**
 * HTTP route tests of the admin console against `next start` (P10-06, ADR-0089): locale routing,
 * `<html lang dir>`, the per-request CSP nonce, and the headers that keep the console out of
 * search engines, caches, frames and referrers.
 */
const baseUrl = inject('baseUrl');

function get(path: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, { redirect: 'manual', headers });
}

function cspNonce(res: Response): string {
  return /'nonce-([^']+)'/.exec(res.headers.get('content-security-policy') ?? '')?.[1] ?? '';
}

describe('locale routing', () => {
  it.each([
    ['fa-IR,fa;q=0.9', '/fa/sign-in'],
    ['en-US', '/en/sign-in'],
  ])('%s → %s', async (language, target) => {
    const res = await get('/sign-in', { 'accept-language': language });
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location') ?? '', baseUrl).href).toBe(`${baseUrl}${target}`);
  });

  it('never redirects to another host', async () => {
    for (const path of ['//evil', '/%5Cevil']) {
      const res = await get(path);
      expect(new URL(res.headers.get('location') ?? '', baseUrl).origin, path).toBe(baseUrl);
    }
  });
});

describe.each([
  { locale: 'en', dir: 'ltr', heading: 'Admin sign-in' },
  { locale: 'fa', dir: 'rtl', heading: 'ورود مدیر' },
])('/$locale/sign-in', ({ locale, dir, heading }) => {
  it('renders the localized page with lang and dir', async () => {
    const res = await get(`/${locale}/sign-in`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(/<html[^>]*>/.exec(html)?.[0]).toContain(`lang="${locale}"`);
    expect(/<html[^>]*>/.exec(html)?.[0]).toContain(`dir="${dir}"`);
    expect(html).toContain(heading);
  });

  it('puts this request’s nonce on every script and no script without it', async () => {
    const res = await get(`/${locale}/sign-in`);
    const nonce = cspNonce(res);
    expect(nonce).not.toBe('');
    const html = await res.text();
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
    expect(cspNonce(await get(`/${locale}/sign-in`))).not.toBe(nonce);
  });

  it('is never indexed, cached, framed or referred', async () => {
    const res = await get(`/${locale}/sign-in`);
    expect(res.headers.get('x-robots-tag')).toMatch(/noindex/);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toMatch(/<meta name="robots" content="[^"]*noindex/);
  });
});

describe('other routes', () => {
  it('robots.txt disallows everything', async () => {
    const res = await get('/robots.txt');
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Disallow: \//);
    expect(res.headers.get('x-robots-tag')).toMatch(/noindex/);
  });

  it('renders console pages as a shell that reads the session in the browser', async () => {
    for (const path of ['/en', '/en/admins', '/en/audit', '/en/security', '/fa/enrol']) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
    }
  });

  it('answers unknown localized paths with 404', async () => {
    expect((await get('/en/nope')).status).toBe(404);
    expect((await get('/fa/admins/x/y')).status).toBe(404);
  });
});
