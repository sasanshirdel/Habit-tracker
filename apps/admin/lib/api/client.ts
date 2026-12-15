import { CSRF_HEADER_NAME } from '@habit/shared-types';
import { ApiError, codeFromResponse } from './errors';

/**
 * HTTP client for the admin API (`/api/v1/admin/*`; P10-06, ADR-0089), in the web client's style
 * (ADR-0009, ADR-0014) but its own code — apps never import each other (ADR-0016).
 *
 * - **Cookie session, no token in storage:** `credentials: 'include'` sends the API's
 *   `__Host-admin_session` cookie (HttpOnly, SameSite=Strict); the client never touches web storage.
 * - **Admin CSRF token in memory only:** read from the bodies of sign-in, session, MFA and step-up
 *   responses (`remember`) and sent as `X-CSRF-Token` on unsafe methods. Every session rotation
 *   (MFA, step-up) hands out a new one. On 403 `CSRF_FAILED` the token is re-read from
 *   `GET /admin/auth/session` and the request is retried once (a CSRF refusal changes nothing).
 * - **Same API only:** paths are relative to the admin API base; absolute or `//host` paths throw.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: HttpMethod;
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface AdminApiOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Called when a request (other than the session read) ends in 401 `UNAUTHENTICATED`. */
  onUnauthenticated?: () => void;
}

export const SESSION_PATH = '/admin/auth/session';

export function buildUrl(baseUrl: string, path: string, query?: RequestOptions['query']): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new TypeError(`API paths must be relative to the API base URL, got "${path}"`);
  }
  let url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== undefined && value !== '') params.append(key, String(value));
    }
    const search = params.toString();
    if (search) url += `?${search}`;
  }
  return url;
}

function retryAfter(response: Response, details: unknown): number | undefined {
  if (details && typeof details === 'object') {
    const value = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    if (typeof value === 'number') return value;
  }
  const header = response.headers.get('retry-after');
  return header && /^\d+$/.test(header.trim()) ? Number(header.trim()) : undefined;
}

export interface AdminApi {
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  get<T>(path: string, query?: RequestOptions['query'], signal?: AbortSignal): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  /** Keep the CSRF token from a response that carries one (`null` after sign-out). */
  remember(csrfToken: string | null): void;
}

export function createAdminApi(options: AdminApiOptions): AdminApi {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = options.timeoutMs ?? 15_000;
  let csrfToken: string | null = null;

  async function send<T>(path: string, init: RequestOptions): Promise<T> {
    const method = init.method ?? 'GET';
    const headers = new Headers({ accept: 'application/json' });
    let body: string | undefined;
    if (init.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.body);
    }
    if (method !== 'GET' && csrfToken) headers.set(CSRF_HEADER_NAME, csrfToken);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await doFetch(buildUrl(options.baseUrl, path, init.query), {
        method,
        headers,
        body,
        credentials: 'include',
        cache: 'no-store',
        signal,
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      if (timeout.aborted) throw new ApiError('TIMEOUT', 'Request timed out.');
      throw new ApiError('NETWORK_ERROR', 'Network error.');
    }
    if (response.status === 204) return undefined as T;
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      if (response.ok) throw new ApiError('INVALID_RESPONSE', 'Invalid response.', response.status);
    }
    if (!response.ok) {
      const envelope =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? ((parsed as { error: { code?: unknown; message?: unknown; details?: unknown } })
              .error ?? {})
          : {};
      throw new ApiError(
        codeFromResponse(response.status, envelope.code),
        typeof envelope.message === 'string' ? envelope.message : `HTTP ${response.status}`,
        response.status,
        retryAfter(response, envelope.details),
        envelope.details && typeof envelope.details === 'object' && !Array.isArray(envelope.details)
          ? (envelope.details as Record<string, unknown>)
          : undefined,
      );
    }
    if (parsed && typeof parsed === 'object' && 'csrfToken' in parsed) {
      const token = (parsed as { csrfToken?: unknown }).csrfToken;
      if (typeof token === 'string') csrfToken = token;
    }
    return parsed as T;
  }

  async function request<T>(path: string, init: RequestOptions = {}): Promise<T> {
    try {
      try {
        return await send<T>(path, init);
      } catch (error) {
        const unsafe = (init.method ?? 'GET') !== 'GET';
        if (!unsafe || !(error instanceof ApiError) || error.code !== 'CSRF_FAILED') throw error;
        csrfToken = null;
        await send(SESSION_PATH, {}); // re-reads the token of the current session
        return await send<T>(path, init);
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED' && path !== SESSION_PATH) {
        options.onUnauthenticated?.();
      }
      throw error;
    }
  }

  return {
    request,
    get: (path, query, signal) => request(path, { query, signal }),
    post: (path, body) => request(path, { method: 'POST', body }),
    put: (path, body) => request(path, { method: 'PUT', body }),
    delete: (path) => request(path, { method: 'DELETE' }),
    remember(token) {
      csrfToken = token;
    },
  };
}
