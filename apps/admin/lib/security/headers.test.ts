import { describe, expect, it } from 'vitest';
import {
  ADMIN_SECURITY_HEADERS,
  ROBOTS_HEADER_VALUE,
  apiOrigin,
  buildContentSecurityPolicy,
  createNonce,
} from './headers';

const header = (name: string) => ADMIN_SECURITY_HEADERS.find((h) => h.key === name)?.value;

describe('admin CSP', () => {
  const nonce = createNonce();
  const csp = buildContentSecurityPolicy({
    nonce,
    isDev: false,
    connectSrc: ['https://api.example.com'],
  });

  it('allows only nonce scripts and the admin API, never inline or eval', () => {
    expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("connect-src 'self' https://api.example.com");
  });

  it('forbids framing, plugins, workers, manifests and foreign base URLs', () => {
    for (const directive of [
      "frame-ancestors 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "worker-src 'none'",
      "manifest-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      'upgrade-insecure-requests',
    ]) {
      expect(csp).toContain(directive);
    }
  });

  it('relaxes only what next dev needs', () => {
    const dev = buildContentSecurityPolicy({ nonce, isDev: true });
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).toContain('ws:');
    expect(dev).not.toContain('upgrade-insecure-requests');
  });

  it('refuses a nonce that could break out of the header', () => {
    expect(() => buildContentSecurityPolicy({ nonce: "x'; script-src *", isDev: false })).toThrow();
  });

  it('makes a fresh 128-bit nonce each time', () => {
    expect(createNonce()).not.toBe(createNonce());
    expect(atob(createNonce())).toHaveLength(16);
  });
});

describe('apiOrigin', () => {
  it('returns the origin of an http(s) URL and nothing otherwise (fail closed)', () => {
    expect(apiOrigin('https://api.example.com/api/v1')).toEqual(['https://api.example.com']);
    expect(apiOrigin('http://localhost:4000/api/v1')).toEqual(['http://localhost:4000']);
    expect(apiOrigin(undefined)).toEqual([]);
    expect(apiOrigin('/api/v1')).toEqual([]);
    expect(apiOrigin('javascript:alert(1)')).toEqual([]);
  });
});

describe('static admin headers', () => {
  it('are never indexed, cached, framed or referred', () => {
    expect(header('X-Robots-Tag')).toBe(ROBOTS_HEADER_VALUE);
    expect(ROBOTS_HEADER_VALUE).toMatch(/noindex/);
    expect(ROBOTS_HEADER_VALUE).toMatch(/nofollow/);
    expect(header('Cache-Control')).toMatch(/no-store/);
    expect(header('X-Frame-Options')).toBe('DENY');
    expect(header('Referrer-Policy')).toBe('no-referrer');
    expect(header('Strict-Transport-Security')).toMatch(/max-age=31536000/);
  });

  it('turn every powerful feature off except WebAuthn on this origin', () => {
    const policy = header('Permissions-Policy') ?? '';
    expect(policy).toContain('camera=()');
    expect(policy).toContain('microphone=()');
    expect(policy).toContain('publickey-credentials-get=(self)');
    expect(policy).toContain('publickey-credentials-create=(self)');
  });
});
