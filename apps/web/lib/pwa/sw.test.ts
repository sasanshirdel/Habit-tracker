import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

/**
 * The shipped service worker (`public/sw.js`, P8-01, ADR-0067), evaluated as is with a fake
 * `self`, and its routing tested through `self.__habitSw.createHabitSw` with in-memory caches.
 */
const ORIGIN = 'https://app.example';
const source = readFileSync(join(import.meta.dirname, '..', '..', 'public', 'sw.js'), 'utf8');

type Handler = (event: unknown) => void;

/** A minimal CacheStorage: url → Response per named cache. */
function memoryCaches() {
  const store = new Map<string, Map<string, Response>>();
  const key = (input: Request | string) =>
    new URL(typeof input === 'string' ? input : input.url, ORIGIN).href;
  const open = async (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const entries = store.get(name)!;
    return {
      match: async (input: Request | string) => entries.get(key(input))?.clone(),
      put: async (input: Request | string, response: Response) => {
        entries.set(key(input), response);
      },
    };
  };
  return {
    store,
    open,
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    match: async (input: string, options?: { cacheName?: string }) =>
      options?.cacheName ? (await open(options.cacheName)).match(input) : undefined,
  };
}

interface HabitSw {
  cacheNames: { shell: string; static: string };
  precacheUrls: string[];
  classifyRequest: (request: Request) => 'static' | 'navigation' | 'bypass';
  offlineUrlFor: (pathname: string) => string;
  precache: () => Promise<void>;
  cleanUp: () => Promise<void>;
  handleFetch: (request: Request) => Promise<Response> | null;
}

function load(scriptUrl = `${ORIGIN}/sw.js?v=abc123`) {
  const handlers = new Map<string, Handler>();
  const self = {
    location: new URL(scriptUrl),
    caches: memoryCaches(),
    fetch: vi.fn(async () => new Response('ok')),
    clients: { claim: vi.fn(async () => undefined) },
    skipWaiting: vi.fn(),
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
  } as Record<string, unknown> & { __habitSw?: unknown };
  runInNewContext(source, { self, URL, Request, Response, Promise, Error });
  const api = self.__habitSw as {
    versionFrom: (url: string) => string;
    createHabitSw: (env: {
      origin: string;
      version: string;
      caches: ReturnType<typeof memoryCaches>;
      fetch: (request: Request) => Promise<Response>;
    }) => HabitSw;
    sw: HabitSw;
  };
  return { self, handlers, api };
}

function create(fetchImpl: (request: Request) => Promise<Response>, version = 'v1') {
  const caches = memoryCaches();
  const fetch = vi.fn(fetchImpl);
  const sw = load().api.createHabitSw({ origin: ORIGIN, version, caches, fetch });
  return { sw, caches, fetch };
}

const navigate = (path: string) =>
  ({ method: 'GET', url: `${ORIGIN}${path}`, mode: 'navigate', headers: new Headers() }) as Request;

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/html' } });

/** `Response.type` is `'default'` for constructed responses; the browser's is `'basic'`. */
const basic = (body: string, status = 200) => {
  const response = new Response(body, { status });
  Object.defineProperty(response, 'type', { value: 'basic' });
  Object.defineProperty(response, 'clone', { value: () => basic(body, status) });
  return response;
};

describe('sw.js wiring', () => {
  it('registers install, activate, message, fetch, push and notificationclick handlers and versions its caches', () => {
    const { handlers, api } = load();
    expect([...handlers.keys()].sort()).toEqual([
      'activate',
      'fetch',
      'install',
      'message',
      'notificationclick',
      'push',
    ]);
    expect(api.sw.cacheNames).toEqual({
      shell: 'habit-shell-abc123',
      static: 'habit-static-abc123',
    });
  });

  it('takes the version from the script URL, and only a safe one', () => {
    const { api } = load();
    expect(api.versionFrom(`${ORIGIN}/sw.js?v=9f8e7d6c5b4a`)).toBe('9f8e7d6c5b4a');
    expect(api.versionFrom(`${ORIGIN}/sw.js`)).toBe('dev');
    expect(api.versionFrom(`${ORIGIN}/sw.js?v=a/b<script>`)).toBe('dev');
  });

  it('skips waiting only when the page asks (the user accepted the update)', () => {
    const { self, handlers } = load();
    handlers.get('message')!({ data: { type: 'HELLO' } });
    expect(self.skipWaiting).not.toHaveBeenCalled();
    handlers.get('message')!({ data: { type: 'SKIP_WAITING' } });
    expect(self.skipWaiting).toHaveBeenCalledOnce();
  });

  it('never skips waiting on install', () => {
    const { self, handlers } = load();
    const pending: Promise<unknown>[] = [];
    handlers.get('install')!({ waitUntil: (promise: Promise<unknown>) => pending.push(promise) });
    expect(self.skipWaiting).not.toHaveBeenCalled();
    return Promise.all(pending);
  });

  it('leaves bypassed requests to the browser (no respondWith)', () => {
    const { handlers } = load();
    const respondWith = vi.fn();
    handlers.get('fetch')!({
      request: { method: 'POST', url: `${ORIGIN}/en/tasks`, mode: 'cors', headers: new Headers() },
      respondWith,
    });
    expect(respondWith).not.toHaveBeenCalled();
  });
});

describe('request routing', () => {
  const { sw } = create(async () => html('x'));
  const get = (url: string, init: { mode?: string; headers?: Record<string, string> } = {}) =>
    ({
      method: 'GET',
      url,
      mode: init.mode ?? 'cors',
      headers: new Headers(init.headers),
    }) as Request;

  it('cache-first for build assets only', () => {
    expect(sw.classifyRequest(get(`${ORIGIN}/_next/static/chunks/app-1a2b.js`))).toBe('static');
    expect(sw.classifyRequest(get(`${ORIGIN}/_next/image?url=x`))).toBe('bypass');
    expect(sw.classifyRequest(get(`${ORIGIN}/en/overview?_rsc=1`))).toBe('bypass');
  });

  it('network-first for page navigations', () => {
    expect(sw.classifyRequest(navigate('/fa/habits'))).toBe('navigation');
  });

  it('never handles API calls, authenticated, cross-origin or non-GET requests', () => {
    expect(sw.classifyRequest(get(`${ORIGIN}/api/v1/habits`))).toBe('bypass');
    expect(sw.classifyRequest(get(`${ORIGIN}/api`))).toBe('bypass');
    expect(sw.classifyRequest(get(`${ORIGIN}/api/v1/auth/session`, { mode: 'navigate' }))).toBe(
      'bypass',
    );
    expect(sw.classifyRequest(get('https://api.example/api/v1/habits'))).toBe('bypass');
    expect(sw.classifyRequest(get('https://cdn.example/_next/static/x.js'))).toBe('bypass');
    expect(
      sw.classifyRequest(
        get(`${ORIGIN}/_next/static/x.js`, { headers: { Authorization: 'Bearer t' } }),
      ),
    ).toBe('bypass');
    expect(sw.classifyRequest({ ...navigate('/en/tasks'), method: 'POST' } as Request)).toBe(
      'bypass',
    );
    expect(sw.handleFetch(get(`${ORIGIN}/api/v1/habits`))).toBeNull();
  });

  it('picks the offline page of the URL locale, English otherwise', () => {
    expect(sw.offlineUrlFor('/fa/habits/123')).toBe('/fa/offline');
    expect(sw.offlineUrlFor('/en')).toBe('/en/offline');
    expect(sw.offlineUrlFor('/')).toBe('/en/offline');
    expect(sw.offlineUrlFor('/de/x')).toBe('/en/offline');
  });
});

describe('caching', () => {
  it('precaches the offline page of every locale, and fails the install on an error', async () => {
    const ok = create(async (request) => html(`offline ${new URL(request.url).pathname}`));
    await ok.sw.precache();
    const shell = ok.caches.store.get(ok.sw.cacheNames.shell)!;
    expect([...shell.keys()]).toEqual([`${ORIGIN}/en/offline`, `${ORIGIN}/fa/offline`]);
    expect(ok.fetch.mock.calls.every(([request]) => request.cache === 'reload')).toBe(true);

    const failing = create(async () => html('down', 503));
    await expect(failing.sw.precache()).rejects.toThrow(/Precache failed/);
  });

  it('serves build assets from the cache after the first fetch', async () => {
    const { sw, fetch, caches } = create(async () => basic('chunk'));
    const request = new Request(`${ORIGIN}/_next/static/chunks/a.js`);
    expect(await (await sw.handleFetch(request))!.text()).toBe('chunk');
    expect(await (await sw.handleFetch(request))!.text()).toBe('chunk');
    expect(fetch).toHaveBeenCalledOnce();
    expect(caches.store.get(sw.cacheNames.static)!.size).toBe(1);
  });

  it('does not cache failed or opaque asset responses', async () => {
    const { sw, caches } = create(async () => new Response('nope', { status: 404 }));
    await sw.handleFetch(new Request(`${ORIGIN}/_next/static/chunks/missing.js`));
    expect(caches.store.get(sw.cacheNames.static)?.size ?? 0).toBe(0);
  });

  it('never stores navigations; falls back to the offline page of the locale', async () => {
    let online = true;
    const { sw, caches } = create(async (request) => {
      if (!online) throw new TypeError('Failed to fetch');
      return html(`page ${new URL(request.url).pathname}`);
    });
    await sw.precache();
    expect(await (await sw.handleFetch(navigate('/fa/habits')))!.text()).toBe('page /fa/habits');
    expect(caches.store.get(sw.cacheNames.shell)!.has(`${ORIGIN}/fa/habits`)).toBe(false);

    online = false;
    expect(await (await sw.handleFetch(navigate('/fa/habits')))!.text()).toBe('page /fa/offline');
    expect(await (await sw.handleFetch(navigate('/en/tasks')))!.text()).toBe('page /en/offline');
  });

  it('a failed navigation without a cached offline page stays a network error', async () => {
    const { sw } = create(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(sw.handleFetch(navigate('/en'))).rejects.toThrow('Failed to fetch');
  });

  it('activate deletes the habit caches of other versions and nothing else', async () => {
    const { sw, caches } = create(async () => html('x'), 'new');
    for (const name of ['habit-shell-old', 'habit-static-old', 'habit-static-new', 'other-app']) {
      await caches.open(name);
    }
    await sw.cleanUp();
    expect((await caches.keys()).sort()).toEqual(['habit-static-new', 'other-app']);
  });
});

interface PushHandlers {
  safePath: (url: unknown) => string;
  notificationFor: (payload: unknown) => [string, Record<string, unknown>];
  handlePush: (data: unknown) => Promise<void>;
  handleClick: (notification: { close: () => void; data?: unknown }) => Promise<unknown>;
}

describe('Web Push handlers (P8-05, ADR-0071)', () => {
  function pushEnv(windows: { url: string; navigate?: unknown }[] = []) {
    const shown: [string, Record<string, unknown>][] = [];
    const clients = windows.map((w) => ({
      ...w,
      focus: vi.fn(async () => undefined),
      ...(w.navigate === undefined ? {} : { navigate: vi.fn(async () => undefined) }),
    }));
    const env = {
      origin: ORIGIN,
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => {
        shown.push([title, options]);
      }),
      clients: {
        matchAll: vi.fn(async () => clients),
        openWindow: vi.fn(async () => undefined),
      },
    };
    const api = load().api as unknown as {
      createPushHandlers: (e: typeof env) => PushHandlers;
    };
    return { push: api.createPushHandlers(env), env, shown, clients };
  }
  const data = (value: unknown) => ({ json: () => value });
  const PAYLOAD = {
    v: 1,
    id: '0192f3a0-0000-7000-8000-000000000001',
    title: 'مرور هفتگی شما آماده است',
    body: 'ببینید هفتهٔ گذشته چطور گذشت',
    url: '/fa/reviews',
    lang: 'fa',
    dir: 'rtl',
  };

  it('shows the rendered notification with icon, tag (dedupe) and dir/lang', async () => {
    const { push, shown } = pushEnv();
    await push.handlePush(data(PAYLOAD));
    expect(shown).toEqual([
      [
        PAYLOAD.title,
        {
          body: PAYLOAD.body,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          tag: PAYLOAD.id,
          lang: 'fa',
          dir: 'rtl',
          data: { url: '/fa/reviews' },
        },
      ],
    ]);
  });

  it('always shows something for a push it cannot read (userVisibleOnly)', async () => {
    const { push, shown } = pushEnv();
    await push.handlePush(null);
    await push.handlePush({
      json: () => {
        throw new SyntaxError('x');
      },
    });
    await push.handlePush(data({ v: 2, title: 'x', id: 'y' }));
    expect(shown.map(([title, o]) => [title, o.data])).toEqual([
      ['Habit Tracker', { url: '/' }],
      ['Habit Tracker', { url: '/' }],
      ['Habit Tracker', { url: '/' }],
    ]);
  });

  it('keeps only same-origin paths', () => {
    const { push } = pushEnv();
    expect(push.safePath('/en/reviews?x=1#a')).toBe('/en/reviews?x=1#a');
    for (const bad of [
      'https://evil.example/x',
      '//evil.example/x',
      'javascript:alert(1)',
      '/\\evil.example',
      42,
      undefined,
    ]) {
      expect(push.safePath(bad)).not.toContain('evil');
      expect(push.safePath(bad).startsWith('/')).toBe(true);
    }
    expect(push.safePath('https://evil.example/x')).toBe('/');
    expect(push.notificationFor({ ...PAYLOAD, url: 'https://evil.example' })[1].data).toEqual({
      url: '/',
    });
  });

  it('click: focuses a window already on the page, else navigates an app window, else opens one', async () => {
    const close = vi.fn();
    const target = `${ORIGIN}/fa/reviews`;
    const exact = pushEnv([{ url: `${ORIGIN}/en/today`, navigate: true }, { url: target }]);
    await exact.push.handleClick({ close, data: { url: '/fa/reviews' } });
    expect(close).toHaveBeenCalled();
    expect(exact.clients[1]!.focus).toHaveBeenCalled();
    expect(exact.env.clients.openWindow).not.toHaveBeenCalled();

    const other = pushEnv([
      { url: 'https://other.example/', navigate: true },
      { url: `${ORIGIN}/en`, navigate: true },
    ]);
    await other.push.handleClick({ close, data: { url: '/fa/reviews' } });
    expect(other.clients[0]!.focus).not.toHaveBeenCalled();
    expect(
      (other.clients[1] as unknown as { navigate: ReturnType<typeof vi.fn> }).navigate,
    ).toHaveBeenCalledWith(target);

    const none = pushEnv([]);
    await none.push.handleClick({ close, data: { url: 'https://evil.example/' } });
    expect(none.env.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });
});
