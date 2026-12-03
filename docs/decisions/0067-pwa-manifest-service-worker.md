# ADR-0067: Installable PWA — per-locale manifest, hand-written service worker, install entry

- **Status:** Accepted (P8-01). Names, icons, caching scope, the update flow and the install UX are interim (ROADMAP decision #57).
- **Date:** 2026-12-03

## Context

Backlog P8-01 (#69) and PRD §3.13 ask for a web app manifest, a service worker, installability,
an offline fallback and an install experience with iOS instructions. Offline data (IndexedDB,
operation queue) is P8-02 (#70), sync is P8-03 (#71) and Web Push P8-05 (#73). The web app renders
every page per request with a CSP nonce (ADR-0011): no page HTML is static, and the signed-in
pages read user data from the API with the browser's session cookie. The CSP already allowed
`worker-src 'self'` and `manifest-src 'self'`. The issue suggested Serwist; AGENTS.md prefers no new
dependency.

## Decision

### 1. One manifest per locale, one app

`GET /{locale}/app.webmanifest` (route handler, prerendered for `en` and `fa`) returns the
manifest in that locale: `name` = `meta.title` (the current product name, "Habit Tracker" /
"ردیاب عادت" — decision #2 is still open), `short_name` from `pwa.shortName`, `lang`, `dir`
(`rtl` for fa), `start_url` `/{locale}/overview`, `display: standalone`, `background_color` and
`theme_color` from the light design tokens (`#FBF9F4`, accent `#8A6420`), shortcuts to the planner
and quick capture (`/{locale}/inbox`). Both share `id: "/"` and `scope: "/"`: whichever language
it was installed in, it is one installed app, and the language switcher (which changes the path
prefix) stays inside its window. The locale layout links the manifest of its locale and adds
`apple-touch-icon` and `apple-mobile-web-app-*` metadata.

Icons (`public/icons/`): `icon.svg` — the shell's brand mark, the accent square with a geometric
"H" drawn from rectangles (no font) — and PNGs rendered from it with ImageMagick (a sandbox tool,
not a dependency): 192, 512, a maskable 512 (mark inside the 80 % safe zone) and a 180 apple-touch
icon. The same mark in both locales.

### 2. A hand-written service worker, no dependency

`public/sw.js` (~150 lines, no build step, no Serwist/Workbox/next-pwa) at scope `/`:

| Request                                                                                           | Strategy                                                                                         |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/_next/static/**` (content-hashed, immutable)                                                    | cache-first; only complete `200` same-origin (`basic`) responses are stored                      |
| page navigation (`mode: navigate`)                                                                | network-first, **never stored**; on a network error the precached `/{locale}/offline` of the URL |
| `/api/**`, any `Authorization` header, cross-origin (the API's own origin), non-GET, RSC/prefetch | not handled at all (no `respondWith`): the browser fetches as if there were no worker            |

Install precaches `/en/offline` and `/fa/offline` (fetched with `cache: 'reload'`); a failure fails
the install. Caches are `habit-shell-<v>` and `habit-static-<v>`; `activate` deletes every other
`habit-…` cache and claims open pages. The version `<v>` is the `v` query of the script URL —
`/sw.js?v=<commit>`, where the commit is `HABIT_SW_VERSION` → `GITHUB_SHA` → `git rev-parse` →
`dev`, computed once in `next.config.ts` and inlined. A new deploy therefore installs a new worker
even when `sw.js` did not change, and its caches start clean.

**No HTML or user data is cached.** Pages are rendered per request with a fresh nonce and may carry
user context, so caching them would replay a nonce and risk serving one user's page to another
(shared device). An offline app shell with data is P8-02 (#70), which owns that policy.

The offline page is a route handler returning self-contained HTML: one `<style>` with the response's
nonce (colours from the tokens, light and dark), no script, font or image; `Cache-Control:
no-store` for HTTP caches. The cached copy keeps its CSP header, which names the same nonce. A
"Try again" link (`href=""`) reloads the URL the user asked for.

The routing logic is `createHabitSw` inside `sw.js` itself; `lib/pwa/sw.test.ts` evaluates the
shipped file with a fake `self` and in-memory caches. We chose this over a TypeScript module plus
a bundling step to keep one artefact with no build tooling.

### 3. Update flow: the user decides

A new worker installs and **waits**. The page's `PwaProvider` shows a banner ("A new version of the
app is ready" — Reload / Later). Reload posts `SKIP_WAITING`; the page reloads on the next
`controllerchange` only when the user chose Reload. Later hides the banner; the update applies when
every tab of the app is closed. The worker never calls `skipWaiting` on its own, so nothing reloads
mid-edit.

### 4. Registration and kill switch

`PwaProvider` (client component in the locale layout) registers `/sw.js?v=…` only when
`NODE_ENV === 'production'` (`next build`, `build:e2e`). In development, and in a build with
`NEXT_PUBLIC_PWA_DISABLED=1`, it **unregisters** every registration of the origin and deletes the
`habit-…` caches instead — the kill switch: rebuild and deploy with the flag set, and every client
drops the worker on its next page load. `/sw.js` is served with `Cache-Control: no-cache` and
`Service-Worker-Allowed: /`.

### 5. Install experience: an entry in Settings

The provider captures `beforeinstallprompt` (and calls `preventDefault`, so no mini-infobar) into
a small store. **Settings → "Install the app"** shows: the Install button where the browser offers a
prompt (Chromium on Android/desktop); on iPhone/iPad (no prompt API) the Share → "Add to Home
Screen" steps; elsewhere a pointer to the browser's own install menu; nothing when the app already
runs installed (`display-mode: standalone` / `window-controls-overlay` / `navigator.standalone`) or
`appinstalled` fired. We chose a Settings entry over an engagement banner: it is unobtrusive and
needs no dismissal state (no `localStorage`); a banner can be added once there is usage data.

### 6. Offline indicator only

An `online`/`offline` banner ("You're offline…") above the phone bottom bar. No queueing: writes
fail as before while offline (P8-02 adds the queue).

## Consequences

- Installable on Android and desktop Chromium; iOS "Add to Home Screen" works with the apple
  metadata and is explained in Settings. Lighthouse is not available in this environment, so the
  issue's "Lighthouse PWA checks in CI" is replaced by unit tests of the manifest's install
  criteria and a Playwright spec (`pwa.spec.ts`: manifest, registration and control, offline page
  in fa and en, no API URL in any cache, the update flow, the install entry). Lighthouse's PWA
  category was also removed upstream (Lighthouse 12).
- The rest of the browser suite runs with `serviceWorkers: 'block'` so no test is answered from a
  cache or loses `page.route` interception; `pwa.spec.ts` opts in.
- A first offline visit to a page never opened before shows the offline page, not the app: there is
  no app shell with data yet (P8-02).
- The cached offline page reuses the nonce of the response it was cached from. It contains no
  script and no user content, so a replayed nonce authorises nothing an attacker controls.

## Alternatives considered

- **Serwist / next-pwa / Workbox:** a dependency and a build plugin for four rules; rejected (AGENTS.md
  "prefer no new dependency"). Revisit if P8-02 needs precache manifests of route chunks.
- **A single manifest plus a locale redirect:** one `lang`/`dir` for both languages; rejected since
  the issue asks for per-locale manifests and fa needs `dir: rtl`.
- **Caching navigations (stale-while-revalidate):** rejected — nonces and per-user pages (above).
- **Automatic `skipWaiting`:** simpler, but could reload or break a page mid-edit; rejected.
