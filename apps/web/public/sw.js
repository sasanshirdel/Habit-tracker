/*
 * Habit Tracker service worker (backlog P8-01, ADR-0067). Hand-written, no dependencies, no build
 * step: this file is served as is from `/sw.js?v=<version>` (scope `/`).
 *
 * What it does — and deliberately does not:
 * - Precaches the offline fallback page of each locale (`/{locale}/offline`).
 * - `/_next/static/**` (content-hashed, immutable): cache-first.
 * - Page navigations: network-first; never stored. When the network fails, the offline page of
 *   the URL's locale answers instead.
 * - Everything else passes through untouched: API calls (`/api/…` here, and the API's own origin,
 *   which is cross-origin), any request with credentials in an `Authorization` header, non-GET
 *   requests, React Server Component and prefetch requests, cross-origin requests. No API response
 *   or user data is ever cached here; offline data and the operation queue are P8-02 (#70).
 * - Versioned caches (`habit-<kind>-<version>`; the version is the `v` query of the script URL,
 *   the build's commit). `activate` deletes every other `habit-…` cache.
 * - Update flow: a new worker waits until the page asks it to take over (`SKIP_WAITING`, sent
 *   when the user accepts the "update available" banner), so a page is never reloaded mid-edit.
 *
 * The routing logic is `createHabitSw`, which has no globals of its own: `sw.test.ts` evaluates
 * this file with a fake `self` and tests it through `self.__habitSw`.
 */
/* global self, URL, Request -- service worker globals (ESLint has no service-worker environment here). */
'use strict';

(function (scope) {
  const CACHE_PREFIX = 'habit-';
  const LOCALES = ['en', 'fa'];
  const DEFAULT_LOCALE = 'en';

  function versionFrom(scriptUrl) {
    const version = new URL(scriptUrl).searchParams.get('v') || 'dev';
    return /^[A-Za-z0-9._-]{1,64}$/.test(version) ? version : 'dev';
  }

  /**
   * @param {{ origin: string, version: string, caches: CacheStorage, fetch: typeof fetch }} env
   */
  function createHabitSw(env) {
    const cacheNames = {
      shell: CACHE_PREFIX + 'shell-' + env.version,
      static: CACHE_PREFIX + 'static-' + env.version,
    };
    const precacheUrls = LOCALES.map((locale) => '/' + locale + '/offline');

    /** `'static'`, `'navigation'` or `'bypass'` (the browser handles it as if there were no worker). */
    function classifyRequest(request) {
      if (request.method !== 'GET') return 'bypass';
      const url = new URL(request.url);
      if (url.origin !== env.origin) return 'bypass';
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return 'bypass';
      if (request.headers.has('authorization')) return 'bypass';
      if (url.pathname.startsWith('/_next/static/')) return 'static';
      if (request.mode === 'navigate') return 'navigation';
      return 'bypass';
    }

    function offlineUrlFor(pathname) {
      const segment = pathname.split('/')[1];
      const locale = LOCALES.indexOf(segment) >= 0 ? segment : DEFAULT_LOCALE;
      return '/' + locale + '/offline';
    }

    async function precache() {
      const cache = await env.caches.open(cacheNames.shell);
      await Promise.all(
        precacheUrls.map(async (path) => {
          const response = await env.fetch(new Request(env.origin + path, { cache: 'reload' }));
          if (!response.ok) throw new Error('Precache failed: ' + path + ' ' + response.status);
          await cache.put(path, response);
        }),
      );
    }

    async function cleanUp() {
      const keep = [cacheNames.shell, cacheNames.static];
      const names = await env.caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && keep.indexOf(name) < 0)
          .map((name) => env.caches.delete(name)),
      );
    }

    async function cacheFirst(request) {
      const cache = await env.caches.open(cacheNames.static);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await env.fetch(request);
      // Only complete, same-origin answers: never an error page or an opaque response.
      if (response.ok && response.status === 200 && response.type === 'basic') {
        await cache.put(request, response.clone());
      }
      return response;
    }

    async function networkFirstNavigation(request) {
      try {
        return await env.fetch(request);
      } catch (error) {
        const fallback = await env.caches.match(offlineUrlFor(new URL(request.url).pathname), {
          cacheName: cacheNames.shell,
        });
        if (fallback) return fallback;
        throw error;
      }
    }

    /** The response for a fetch event, or `null` to leave the request to the browser. */
    function handleFetch(request) {
      switch (classifyRequest(request)) {
        case 'static':
          return cacheFirst(request);
        case 'navigation':
          return networkFirstNavigation(request);
        default:
          return null;
      }
    }

    return {
      cacheNames,
      precacheUrls,
      classifyRequest,
      offlineUrlFor,
      precache,
      cleanUp,
      handleFetch,
    };
  }

  const sw = createHabitSw({
    origin: scope.location.origin,
    version: versionFrom(scope.location.href),
    caches: scope.caches,
    fetch: (input, init) => scope.fetch(input, init),
  });
  scope.__habitSw = { createHabitSw, versionFrom, sw };

  scope.addEventListener('install', (event) => {
    // No skipWaiting here: an update waits for the user (see the header comment).
    event.waitUntil(sw.precache());
  });

  scope.addEventListener('activate', (event) => {
    event.waitUntil(sw.cleanUp().then(() => scope.clients.claim()));
  });

  scope.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') scope.skipWaiting();
  });

  scope.addEventListener('fetch', (event) => {
    const response = sw.handleFetch(event.request);
    if (response) event.respondWith(response);
  });
})(self);
