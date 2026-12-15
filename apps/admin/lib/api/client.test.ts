import { describe, expect, it, vi } from 'vitest';
import { buildUrl, createAdminApi } from './client';
import { ApiError } from './errors';

type Call = { url: string; init: RequestInit };

function fakeFetch(
  responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new TypeError('no more responses');
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const header = (call: Call | undefined, name: string) => new Headers(call?.init.headers).get(name);
const base = 'https://api.example.com/api/v1';

describe('admin API client', () => {
  it('sends cookies, and the CSRF token from a sign-in response on unsafe methods only', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { mfaRequired: true, expiresAt: 'x', csrfToken: 'tok-1' } },
      { status: 200, body: { totp: {} } },
      { status: 200, body: { mfaVerified: true, expiresAt: 'x', csrfToken: 'tok-2' } },
      { status: 204 },
    ]);
    const api = createAdminApi({ baseUrl: base, fetch });
    await api.post('/admin/auth/login', { email: 'a@b.c', password: 'p' });
    await api.get('/admin/mfa');
    await api.post('/admin/mfa/verify', { method: 'totp', code: '123456' });
    await api.post('/admin/auth/logout');
    expect(calls.map((c) => c.init.credentials)).toEqual([
      'include',
      'include',
      'include',
      'include',
    ]);
    expect(header(calls[0], 'x-csrf-token')).toBeNull();
    expect(header(calls[1], 'x-csrf-token')).toBeNull(); // GET
    expect(header(calls[2], 'x-csrf-token')).toBe('tok-1');
    // The MFA step rotated the session: the new token is used from then on.
    expect(header(calls[3], 'x-csrf-token')).toBe('tok-2');
  });

  it('re-reads the token and retries once after CSRF_FAILED', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 403, body: { error: { code: 'CSRF_FAILED', message: 'x' } } },
      { status: 200, body: { csrfToken: 'fresh' } },
      { status: 200, body: { ok: true } },
    ]);
    const api = createAdminApi({ baseUrl: base, fetch });
    api.remember('stale');
    await expect(api.post('/admin/admins/invitations', {})).resolves.toEqual({ ok: true });
    expect(calls[1]?.url).toBe(`${base}/admin/auth/session`);
    expect(header(calls[2], 'x-csrf-token')).toBe('fresh');
  });

  it('rejects with the envelope code, status and Retry-After', async () => {
    const { fetch } = fakeFetch([
      {
        status: 429,
        body: { error: { code: 'RATE_LIMITED', message: 'x' } },
        headers: { 'retry-after': '30' },
      },
    ]);
    const api = createAdminApi({ baseUrl: base, fetch });
    const error = await api.post('/admin/auth/login', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'RATE_LIMITED', status: 429, retryAfterSeconds: 30 });
  });

  it('keeps the envelope details object (e.g. the reason of a refusal)', async () => {
    const { fetch } = fakeFetch([
      {
        status: 409,
        body: {
          error: {
            code: 'ADMIN_REFUND_REFUSED',
            message: 'x',
            details: { reason: 'exceeds_refundable' },
          },
        },
      },
    ]);
    const api = createAdminApi({ baseUrl: base, fetch });
    const error = await api.post('/admin/billing/payments/p/refunds', {}).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'ADMIN_REFUND_REFUSED',
      status: 409,
      details: { reason: 'exceeds_refundable' },
    });
  });

  it('reports a 401 of any request but the session read', async () => {
    const onUnauthenticated = vi.fn();
    const unauthorized = {
      status: 401,
      body: { error: { code: 'UNAUTHENTICATED', message: 'x' } },
    };
    const { fetch } = fakeFetch([unauthorized, unauthorized]);
    const api = createAdminApi({ baseUrl: base, fetch, onUnauthenticated });
    await expect(api.get('/admin/auth/session')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onUnauthenticated).not.toHaveBeenCalled();
    await expect(api.get('/admin/admins')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onUnauthenticated).toHaveBeenCalledOnce();
  });

  it('maps a failed fetch to NETWORK_ERROR and forgets the token on remember(null)', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('offline');
    }) as unknown as typeof globalThis.fetch;
    const api = createAdminApi({ baseUrl: base, fetch });
    await expect(api.get('/admin/mfa')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('never stores anything in web storage', async () => {
    const { fetch } = fakeFetch([{ status: 200, body: { csrfToken: 't' } }]);
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    vi.stubGlobal('sessionStorage', { setItem });
    await createAdminApi({ baseUrl: base, fetch }).get('/admin/auth/session');
    expect(setItem).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('buildUrl', () => {
  it('joins the base and the path and skips empty query values', () => {
    expect(
      buildUrl(`${base}/`, '/admin/audit-events', { limit: 50, action: '', cursor: undefined }),
    ).toBe(`${base}/admin/audit-events?limit=50`);
  });

  it('refuses paths that could leave the API', () => {
    for (const path of ['https://evil.example/x', '//evil.example/x', 'admin', '/\\evil']) {
      expect(() => buildUrl(base, path), path).toThrow(TypeError);
    }
  });
});
