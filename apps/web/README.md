# @habit/web

Next.js 16 App Router frontend, bilingual from the first page:

- **Configuration:** `next.config.ts` also loads the repository-root `.env` (created from
  `.env.example`; `apps/web/.env.local` and real environment variables win), so
  `NEXT_PUBLIC_API_BASE_URL` reaches the app in local development; when it is unset the browser calls
  `/api/v1` on the web origin (reverse proxy only) and the dev server warns (ADR-0014 addendum).
- **i18n with next-intl** (P1-10, ADR-0004): `/en` (LTR) and `/fa` (RTL); `<html lang dir>` comes
  from the `[locale]` segment. `/` and other unprefixed paths redirect (307) to the negotiated
  locale — `NEXT_LOCALE` cookie, then `Accept-Language`, then `defaultLocale` from
  `@habit/localization` (interim `en`, open owner decision).
  - `lib/i18n/routing.ts` — locales, prefix, cookie; `lib/i18n/request.ts` — per-request locale,
    messages, formats, time zone; `lib/i18n/navigation.ts` — locale-aware `Link`, `redirect`,
    `useRouter` (use these, not `next/link`, for internal links).
  - `lib/i18n/messages/{en,fa}.json` — ICU messages. Keys are typed from `en.json`
    (`global.d.ts`); a test fails on missing/extra keys, empty values, mismatched ICU arguments or
    unparsable messages.
  - `lib/i18n/formats.ts` — named date/number formats (`{date, date, long}`, `format.number(x,
'percent')`). Persian gets Persian digits; dates use the locale's default calendar (Solar
    Hijri for `fa`) for now.
  - Unknown paths under a locale render the localized `app/[locale]/not-found.tsx`.
- **Design system** (P1-09, ADR-0013): Tailwind CSS v4 + `@habit/ui/styles.css` (tokens, themes,
  primitives). The locale layout renders `<html data-theme>` from the `theme` cookie (dark default,
  light, system — no flash), wraps the app in `UiProvider` (direction + CSP nonce) and mounts the
  localized `Toaster`. `components/theme-switcher.tsx` sets the cookie. Fonts are self-hosted from
  `@fontsource-variable/inter` and `@fontsource-variable/vazirmatn` (served from `/_next/static/media`).
- Security headers (P1-08, ADR-0011): `proxy.ts` sets a per-request nonce Content-Security-Policy
  and then runs next-intl's locale routing with the nonce already on the request, so Next.js adds
  the nonce to its scripts on every page (pages render dynamically — the locale layout calls
  `connection()`). `next.config.ts` adds static headers (HSTS, `nosniff`, frame/referrer/
  permissions policies) from `lib/security/headers.ts`. Never add inline `<script>`; use
  `next/script` with the nonce from the `x-nonce` request header.

- **Landing page** (ADR-0033): `/{locale}` renders `components/landing/landing-page.tsx` —
  server-rendered and complete without JavaScript, copy in the `home` messages. Client islands:
  `hero-scene.tsx` (CSS 3D lattice fallback, lazy-loads the vanilla WebGL2 helix in `hero-gl.ts`;
  `data-scene` = `css` | `gl` | `still`), `landing-motion.tsx` (reveals, parallax, tilt, counters;
  `data-motion` = `off` | `on` | `reduced`) and the theme menu. Mockups (`mockups.tsx`) are HTML/CSS
  on deterministic `sample-data.ts`, labelled "Sample data". Styles in `landing.css` use only the
  `--token-landing-*` tokens (`color-mix()` for hairlines) and logical properties. Fonts: Geist and
  Instrument Serif self-hosted in `app/fonts/` (`landing.ts`, OFL texts and hashes in its README),
  landing root only. Playwright: `e2e/browser/landing.spec.ts`.

- **Habits screen** (P3-07, ADR-0035): `/{locale}/habits` renders `components/habits/habits-view.tsx`
  below the `AuthGate`. Data: `lib/habits/queries.ts` — `useHabitWeek` (`GET /habits/week`, one
  read for every habit of a week; previous week kept on screen while the next loads), categories,
  archived habits and the writes; `useCheckIn` is optimistic (`lib/habits/optimistic.ts`: predict
  the cell, apply the API's answer, roll back only that cell on an error, refetch on
  `VERSION_CONFLICT`), serialised per cell, retried with the same `operationId`. UI:
  `habit-matrix.tsx` (WAI-ARIA grid, roving tabindex — `nextPosition` mirrors arrows in RTL —
  Home/End, `S` skip, Delete clear), memoised `habit-row.tsx`, `day-cell.tsx` (status icon + fill +
  accessible name; yes/no toggle or a `Popover` value editor), `habit-dialog.tsx` (create/edit on
  react-hook-form with `lib/habits/habit-form.ts`, which validates the body with the shared
  `habitCreateSchema`). Dates, durations (`h:mm`) and Persian digits: `lib/habits/format.ts`;
  habit colours are the `habit-*` tokens of `@habit/ui` (literal class map), icons
  `lib/habits/icons.ts`. Tests: `components/habits/habits.test.tsx`, `lib/habits/habits-lib.test.ts`,
  Playwright `e2e/browser/habits.spec.ts` (journeys in en and fa, 40-habit timing, tablet).
- **Goals** (P4-01, ADR-0039): `/{locale}/goals` renders `components/goals/goals-view.tsx`
  (filters: active / archived / recently deleted, status, type, category; sort by priority, target
  date or newest; undelete) and `/{locale}/goals/{goalId}` renders `goal-detail-view.tsx` (status
  select, edit, archive / restore, delete with confirmation; archived goals read-only). Create/edit
  is `goal-dialog.tsx` on react-hook-form with `lib/goals/goal-form.ts` (shared `goalCreateSchema`,
  API field errors on their fields). Data: `lib/goals/queries.ts`. Categories are the habit
  categories. Dates use the account's calendar (Solar Hijri + Persian digits for fa).
  Since P4-02 (ADR-0041) the goal page also shows progress (`goal-progress.tsx`: summary bar,
  plain-SVG cumulative chart with a data table, record form, append-only history with correct /
  void) and milestones (`goal-milestones.tsx`: tick, move up/down, add/edit dialog, delete). Data:
  `lib/goals/progress-queries.ts` (one cache entry per goal, keeps the goal's version current);
  input parsing and chart layout: `lib/goals/progress.ts`. Tests: `goal-progress.test.tsx`,
  Playwright `e2e/browser/goal-progress.spec.ts` (en, fa, 360 px).

- **Tasks** (P4-06, ADR-0043): `/{locale}/tasks` renders `components/tasks/tasks-view.tsx` —
  List, Calendar (agenda by due date) and Board (`task-board.tsx`, kanban by status) chosen with
  `?view=`; filters, debounced search and sort over one `GET /tasks` (top-level tasks). Board moves:
  pointer drag on the grip (native pointer events), keyboard (Space/Enter, arrows mirrored in RTL,
  Escape; live region) or the card menu's "Move to…"; optimistic with rollback (`useMoveTask`).
  Create/edit: `task-dialog.tsx` + `lib/tasks/task-form.ts` (shared `taskCreateSchema`; tag chips,
  live checklist, subtasks). Pure helpers: `lib/tasks/views.ts`. Phones: one column at a time
  behind tabs. Tests: `tasks.test.tsx`, Playwright `e2e/browser/tasks.spec.ts` (en, fa, 360 px).

- **Eisenhower matrix** (P4-08, ADR-0046): `/{locale}/tasks?view=matrix` renders
  `components/tasks/task-matrix.tsx` — open top-level tasks in Do first / Schedule / Delegate /
  Eliminate (named in words, axis labels) and an Unclassified tray. Moves set the `urgent` /
  `important` flags: pointer drag, keyboard (arrows mirrored in RTL, Down to the tray; live region;
  focus back on the card) via the shared `use-card-move.ts` hook (also used by the board), or the
  card menu's "Move to"; optimistic with rollback (`useClassifyTask`). The task dialog has the
  "Place on the matrix" / Urgent / Important toggles and a "Due soon — urgent?" hint that is never
  applied. Pure helpers: `lib/tasks/matrix.ts`. Phones: one section at a time behind tabs. Tests:
  `task-matrix.test.tsx`, Playwright `e2e/browser/task-matrix.spec.ts` (en, fa, 360 px).

- **Planner** (P4-07, ADR-0045): `/{locale}/planner` renders `components/planner/planner-view.tsx`
  — week and day views (`?view=week|day&date=`; phones always the day view) over one
  `GET /planner` for the week. `planner-board.tsx` draws the 15-minute grid, the unscheduled-task
  tray and the blocks with text conflict badges; moves: pointer drag on a grip (native pointer
  events; lower edge resizes; tray tasks drop onto a day), keyboard (Space/Enter, Up/Down 15 min,
  Left/Right a day in the week view mirrored in RTL, Escape; live region; focus back on the block)
  or the dialogs (`block-dialog.tsx`: "Schedule…" and edit/move; `availability-dialog.tsx`).
  Optimistic moves with rollback (`lib/planner/queries.ts`); pure helpers `lib/planner/grid.ts`.
  Tests: `planner.test.tsx`, Playwright `e2e/browser/planner.spec.ts` (en, fa, 360 px).
- **Schedule suggestions** (P4-10, ADR-0048): "Suggest a schedule" on the planner toolbar opens
  `components/planner/suggestions-dialog.tsx` for the selected date over `GET /planner/suggestions`
  (fetched fresh on each opening, never cached). Proposals are dashed "Suggestion" preview blocks
  with their reasons in words; untick, re-time (15-minute selects in the locale's digits) or
  remove; edits are re-checked with the engine's `checkSuggestionApply`. Only "Apply N blocks"
  writes (`POST /planner/suggestions/apply`, all or none); a 409 `SUGGESTION_CONFLICT` offers new
  suggestions. Live region, 44 px targets, RTL. Tests: `suggestions.test.tsx`, Playwright
  `e2e/browser/planner-suggestions.spec.ts` (en, fa, 360 px).
- **Focus timer** (P5-01, ADR-0049): `/{locale}/focus` (the Focus section) renders
  `components/focus/focus-view.tsx` over `GET /focus/state`. The countdown is drawn from the
  server's timestamps and the measured clock offset (`use-focus-clock.ts`: animation frames, a 1 s
  tick and `visibilitychange` only trigger redraws); when a segment runs out the page refetches
  and the server settles it. Start / pause / resume / finish / skip break / +5 min / abandon,
  task and goal pickers (`?taskId=` / `?goalId=` preselect), a distraction-free full-screen view
  (Escape leaves), today against the target, `focus-history.tsx`, `focus-settings-dialog.tsx`;
  the tab title shows the time left; a live region announces phase changes. Data layer
  `lib/focus/queries.ts`. Entry: the nav and "Focus timer" on the planner. Tests:
  `focus.test.tsx`, Playwright `e2e/browser/focus.spec.ts` (en, fa, 360 px, hidden tab with
  `page.clock`).
- **Focus analytics** (P5-02, ADR-0050): `/{locale}/focus?view=analytics` (Timer / Analytics
  links above both views) renders `components/focus/focus-analytics.tsx` over
  `GET /focus/analytics` (`useFocusAnalytics`): a 7 / 30 / 90-day or custom range, KPI tiles,
  per-day bars with the daily target line (weekly above 92 days), the hour-of-day chart and the top
  tasks / goals. Plain SVG (no chart dependency), each chart with a `<desc>` summary and a data
  table; mirrored in RTL, Persian digits and the profile calendar; empty state. Tests:
  `focus-analytics.test.tsx`, Playwright `e2e/browser/focus-analytics.spec.ts` (en, fa, 360 px,
  empty).
- **Journal** (P5-03, ADR-0051): `/{locale}/journal` (the Journal section) renders
  `components/journal/journal-view.tsx`: search box (debounced `?q=`; matches highlighted from the
  API's ranges by `highlighted.tsx`), tag / mood / day filters in the URL, the month calendar
  (`journal-calendar.tsx`: the user's calendar and week start, locale digits, counts in the
  accessible names), the list with "Show more", empty states, and `journal-editor.tsx` on
  `?entry=new|<id>` (title, `dir="auto"` body, date, `mood-picker.tsx`, tag chips; autosave 800 ms
  after typing with `expectedVersion`, a load-newer / keep-mine choice on 409, delete with
  confirmation). Data: `lib/journal/queries.ts`. Tests: `journal.test.tsx`, Playwright
  `e2e/browser/journal.spec.ts` (en, fa with the Arabic ي query, calendar, two-tab conflict, 360 px).
- **Quick capture** (P5-04, ADR-0052): `components/capture/quick-capture.tsx`, mounted by the shell
  on every app page: `QuickCaptureHeader` (Capture button and inbox link with the waiting count,
  from `md`) and `QuickCapture` (floating button above the phone bottom bar, the global `Alt+N` /
  `C` shortcut — never in fields or over another dialog — and the dialog: Enter saves, Shift+Enter
  is a new line, draft mirrored to `sessionStorage`, "Try again" after a failed save, focus back
  to the opener). `/{locale}/inbox` renders `inbox-view.tsx` (Make task, Add to journal, Edit,
  Discard with Undo; live-region confirmations). Data: `lib/captures/queries.ts`. Tests:
  `capture.test.tsx`, Playwright `e2e/browser/capture.spec.ts` (shortcut and header button from
  several pages, ≤ 2 interactions, convert to task / journal, discard + undo; fa 360 px FAB, RTL).
- **Wellbeing** (P5-05, ADR-0053): `/{locale}/settings/wellbeing` renders
  `components/wellbeing/wellbeing-settings.tsx` (the explicit opt-in: consent dialog with an
  agreement box, turn-off dialog with an optional delete-all, delete all). `/{locale}/wellbeing`
  renders `wellbeing-view.tsx` (while off only a link to settings; while on a check-in with three
  text-labelled 1–5 scales in `scale-picker.tsx`, a 7 / 30-day SVG chart of daily averages with a
  table, recent check-ins with confirmed deletes). `wellbeing-prompt.tsx` sits on the journal page
  only while on. Data: `lib/wellbeing/queries.ts`. Tests: `wellbeing.test.tsx`, Playwright
  `e2e/browser/wellbeing.spec.ts` (off by default, opt in, check in, chart, delete all, turn off;
  fa RTL and 360 px).
- **Reviews** (P4-09, ADR-0047): `/{locale}/reviews` renders `components/reviews/reviews-view.tsx`
  (`?kind=daily|weekly&date=`, prev / today / next) over `GET /reviews/preview`. `review-flow.tsx`
  is the four-step guided review (summary, reflect with a 1–5 rating, next focus, finish) keyed by
  period; answers autosave (`PUT /reviews`, 0.8 s after typing and on leaving a step, with
  `expectedVersion`; a conflict stops autosave and says to reload); completing freezes the numbers.
  `review-metrics.tsx` says every number in words (the bar only repeats the text);
  `review-history.tsx` pages past reviews ten at a time. Entry points: "Review today" / "Review
  this week" on the planner; no nav item. Data layer `lib/reviews/queries.ts`. Tests:
  `reviews.test.tsx`, Playwright `e2e/browser/reviews.spec.ts` (en, fa, 360 px).

- **Habits on phones** (P3-08, ADR-0036): below `md` (768 px) `HabitsView` renders
  `habits-mobile.tsx` instead of the matrix (`use-wide-layout.ts`: `matchMedia` through
  `useSyncExternalStore`, `null` → skeleton; only one layout is ever in the DOM), over the same
  queries, check-ins and dialogs. `week-strip.tsx`: seven day buttons (`aria-pressed` selected,
  `aria-current="date"` today, per-day progress) and a pointer-event swipe — `swipeStep` in
  `lib/habits/mobile.ts` (≥ 48 px, mostly horizontal; content follows the finger, so RTL mirrors);
  `touch-action: pan-y` keeps vertical scrolling. `habit-card.tsx`: one card per habit for the
  selected day — 48 px toggle or value bottom sheet (`ValueEditor` from `day-cell.tsx` with
  `touch`), menu with Skip/Clear/Edit/Archive/Delete, streak, 30-day % or period progress,
  decorative 7-dot mini-week. New habit button beside the category filter; the
  create/edit dialog is full screen below `md`. Every control ≥ 44 × 44 px. Tests:
  `components/habits/habits-mobile.test.tsx`, Playwright `e2e/browser/habits-mobile.spec.ts`
  (360×740 and 390×844, en and fa: journey, no page overflow, touch-target sizes); shared steps in
  `e2e/browser/habits-helpers.ts`.
- **Habit detail page** (P3-09, ADR-0037): `/{locale}/habits/{habitId}` renders
  `components/habits/detail/habit-detail-view.tsx` below the `AuthGate` (the server page only
  checks the id's shape). Data: `lib/habits/detail-queries.ts` (habit, statuses, metrics, notes,
  activity, the calendar check-in and note writes; keys under `['habits', 'detail', id]`, 404 →
  not-found state); pure helpers in `lib/habits/detail.ts` (month grids and month shifts in the
  user's calendar and week start, heatmap columns and levels, stats windows, schedule in words,
  `editorRowOf` to reuse the matrix's `ValueEditor` and dialog). Parts: `history-calendar.tsx`
  (month view; Done/Skip/Clear or the value editor in a popover for today and past days),
  `habit-heatmap.tsx` (ARIA grid, roving tab stop, arrows mirrored in RTL, hatched/dashed/dotted
  patterns, legend, summary), `habit-trends.tsx` (SVG bars + data table), `habit-notes.tsx`
  (private notes, shared `habitNoteBodySchema` for feedback), `habit-activity.tsx`. Entry points:
  the matrix row name (pointer) and row menu "Open …" (keyboard), the phone card's name. Tests:
  `components/habits/detail/habit-detail.test.tsx`, Playwright `e2e/browser/habit-detail.spec.ts`
  (en and fa journey, heatmap keyboard, 360 px, unknown habit).
- **Habit templates and onboarding** (P3-10, ADR-0038): the library is the static, versioned
  `HABIT_TEMPLATES` of `@habit/shared-validation`, bundled (no fetch). "Browse templates" (habits
  header, empty state, full width on phones) opens `components/habits/template-library.tsx`
  (category chips, search with Persian letter folding); a card opens `HabitDialog` in `template`
  mode, prefilled by `templateFormValues` (`lib/habits/templates.ts`) and saved through
  `useCreateFromTemplates` → `POST /habits/from-templates` (category by name). While the user has
  no active habits, `components/habits/onboarding.tsx` replaces the empty state: focus areas, time
  per day, time of day, then an editable 3–5 habit starter routine added in one batch; "Skip for
  now" on every step; skip/finish remembered in `localStorage` (`habit:onboarding`). Tests:
  `components/habits/templates.test.tsx`, Playwright `e2e/browser/habit-templates.spec.ts` (en and
  fa onboarding journey, skip → library → customise → add, 360 px fa); `signUpAndSignIn` skips
  onboarding unless `keepOnboarding`.

- **Application shell** (P1-11, ARCHITECTURE §7): pages in the `app/[locale]/(app)` route group
  (no URL segment) render inside `components/shell/app-shell.tsx`:
  - skip link (first focusable) → `main#main`; `RouteFocus` moves focus to `main` after every
    client-side navigation;
  - `SidebarNav` (`md`: icon rail, `lg`: full sidebar) at the inline start, `MobileNav` (below `md`:
    bottom bar + "More" bottom sheet on the `Dialog` primitive), both labelled `navigation`
    landmarks; the current section has `aria-current="page"`;
  - a `banner` with the brand (phones), `LanguageSwitcher` (same page, other locale) and the theme
    switcher.
  - Sections, their order, their mobile slot and whether their icon flips in RTL live in
    `lib/navigation/sections.ts`; labels are `nav.*` messages, placeholder copy `sections.*`.
  - Each section page is a placeholder until its feature lands (`/habits` since P3-07) (`components/shell/section-page.tsx`: heading +
    `EmptyState`), `noindex`. Page content sits behind `components/auth/auth-gate.tsx` (P2-09,
    ADR-0020): it renders only after `GET /auth/session` confirmed a session, otherwise the visitor
    goes to `/{locale}/auth/sign-in?next=…` (a server-side check is impossible while the API cookie
    is host-only on another origin, ADR-0019). UX only — never put user data in a page component.
    Overview is at `/{locale}/overview` (interim, see ROADMAP decision #10).

- **Auth pages** (P2-09, ADR-0020): `/{locale}/auth/sign-in` and `/{locale}/auth/sign-up`
  (`app/[locale]/auth`), React Hook Form with the shared credential schemas
  (`lib/forms/schema-resolver.ts`), `lib/auth/session.ts` (`useSession`: signed in / signed out /
  error), `lib/auth/actions.ts` (`signUp`, `signIn` — keeps the CSRF token in memory — and
  `signOut`), `lib/auth/redirect.ts` (`safeNextPath`: `next` only for in-app section paths),
  `components/auth/account-menu.tsx` (banner: who is signed in, sign out). Messages: `auth.*`.
  Server answers in forms (ADR-0027): `lib/forms/server-errors.ts` puts a `400 VALIDATION_FAILED`
  issue on the matching field (`applyServerFieldErrors(error, form, fieldsInVisualOrder)` in every
  submit `catch`, before the form-level message) — same localized text, `aria-invalid`,
  `aria-describedby`, focus on the first invalid field. Any 401 `UNAUTHENTICATED` from the app's
  API client re-checks the session once (`recheckSession`, wired in `QueryProvider`); signed out →
  cached data dropped, `reason: 'expired'`, the gate goes to sign-in with the page as `next` and
  the sign-in form says the session ended. Playwright: `e2e/browser/forms-session.spec.ts`.

- **Settings → Sessions and security** (P2-08, ADR-0023): `/{locale}/settings/security`
  (`app/[locale]/(app)/settings/security`, linked from `/settings`), `components/settings/
security-settings.tsx` (devices with "This device", sign out one / all others behind a
  confirmation dialog, recent security activity) on `lib/auth/account.ts` (`useAccountSessions`,
  `useSecurityEvents` — infinite queries — `useRevokeSession`, `useRevokeOtherSessions`).
  Messages: `settings.*`. Playwright: `e2e/browser/sessions.spec.ts`.

- **Settings → Profile / Preferences** (P2-07, ADR-0024): `/{locale}/settings/profile` (display
  name) and `/{locale}/settings/preferences` (language, time zone, calendar, week start, theme) in
  `components/settings/{profile,preferences}-settings.tsx`, on `lib/account/preferences.ts`
  (`useProfile`, `usePreferences`, update mutations, `applyTheme`, `useDateDisplay` — the profile
  time zone and `Intl` calendar for any date shown to a signed-in user). Saving a language moves to
  that locale's route; the shell's theme switcher (`syncWithAccount`) follows and saves the
  account theme. Playwright: `e2e/browser/profile-preferences.spec.ts`.

- **Settings → Your data** (P2-10, ADR-0025): `/{locale}/settings/privacy` in
  `components/settings/privacy-settings.tsx`, on `lib/account/privacy.ts` — "Download my data"
  (`useExportData`: CSRF-protected `POST /account/export`, saved with an object URL, nothing
  stored) and "Delete account" (dialog with the current password and the email address typed out,
  `useDeleteAccount`; on success the session becomes `signed-out` with reason `account-deleted`
  and `AuthGate` moves to `/{locale}/auth/account-deleted`). The emailed restore link opens
  `/{locale}/auth/restore-account#token=…` (`components/auth/restore-account.tsx`, token read from
  the fragment, restored on a button press, no automatic sign-in). Both auth pages are `noindex`.
  Playwright: `e2e/browser/privacy.spec.ts`.

- **Settings → Plan and billing** (P9-08 part 2, ADR-0100): `/{locale}/settings/billing` in
  `components/billing/billing-view.tsx`, on `lib/billing/{queries,state,money,navigate}.ts` — plan
  and state, paid plans with server prices (exact minor-unit formatting; IRR as Toman), checkout
  (fresh `checkoutKey`, no amount) → same-tab `https:` provider page, the return section that polls
  the payment from the API (`?payment=` never trusted; the payment id waits in `sessionStorage`),
  cancel / resume / provider portal, history. Buying hides while the `payments` module is off.
  Playwright: `e2e/browser/billing.spec.ts` (no provider configured).

- **Data layer** (P1-12, ADR-0014): `lib/api/client.ts` (`createApiClient`; the app's instance is
  `lib/api/api.ts`, base URL `NEXT_PUBLIC_API_BASE_URL`), `lib/api/errors.ts` (`ApiError`, client
  codes), `lib/api/query-client.ts` (TanStack Query defaults, `QueryProvider` in the locale layout),
  `lib/api/error-messages.ts` (`useErrorMessage()` → `apiErrors.<CODE>`), `lib/api/queries/*`
  (`queryOptions` per resource). Standard error state: `components/status/query-error.tsx`. Demo:
  `/{locale}/status` (API liveness/readiness from the browser). Every API error code needs an
  `apiErrors` message in both catalogues (test). Cookies only — never put tokens in web storage.

Use logical CSS properties/utilities (`ms-*`, `pe-*`, `start-*`, `text-start`) — never physical
left/right; ESLint rejects physical utilities in class names and a test scans the stylesheets.
No raw colour values outside the tokens (`lib/design-guard.test.ts`).

## Tests

```bash
pnpm --filter @habit/web test        # unit + component (jsdom): messages parity, formatting, proxy routing, CSP, shell
pnpm --filter @habit/web build
pnpm --filter @habit/web test:e2e    # HTTP route tests against `next start` (lang/dir, redirects, nonce, shell)
```

### Browser tests (Playwright, P1-13, ADR-0015)

`e2e/browser/*.spec.ts` drive headless Chromium against the production build under `next start`
(`127.0.0.1:3100`) and the built API (`127.0.0.1:4100`, `NODE_ENV=production`) on PostgreSQL and
Redis — Playwright starts both (`playwright.config.ts`), or reuses ones already running locally.
Covered: `<html lang dir>` and the computed direction, locale negotiation and the switcher; the
shell at phone/tablet/desktop in `fa` and `en` (bottom bar / icon rail / sidebar, inline start,
no horizontal overflow); the keyboard journey (skip link, "More" sheet focus trap, Escape, focus
after navigation); CSP enforcement (injected inline script and handler blocked, foreign
`connect-src` refused, menus and the sheet stay inside the policy); `/status` calling the API
cross-origin. Every test also fails on any CSP violation, `console.error` or uncaught error.

```bash
# PostgreSQL + Redis running, migrations applied (pnpm --filter @habit/api db:migrate:deploy)
export DATABASE_URL=postgresql://… REDIS_URL=redis://127.0.0.1:6379
pnpm build:deps                                                # the API the suite starts
pnpm --filter @habit/worker build                              # the worker it starts (emails, P2-04)
pnpm --filter @habit/web exec playwright install --only-shell chromium   # once per Playwright version
pnpm --filter @habit/web build:e2e                             # web build pointing at the suite's API
pnpm --filter @habit/web test:browser                          # report: playwright-report/, traces: test-results/
```

The suite's API also runs with an ephemeral VAPID key pair generated by `playwright.config.ts` (P8-05,
ADR-0071), so Web Push is available; `push.spec.ts` stubs `PushManager` (headless Chromium has no push
service) and allows the service worker.

`build:e2e` also sets a sentinel `AI_API_KEY` (P7-01, ADR-0061) that `ai-secrecy.spec.ts` must not
find anywhere in the build. It bakes `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:4100/api/v1` into the bundle; the
route tests (`test:e2e`) pass on that build too. Behind an HTTP proxy, set
`NO_PROXY=127.0.0.1,localhost`.

Since P2-04 (ADR-0021) the suite also starts the worker with `MAIL_TRANSPORT=outbox`: emails land
as JSON files in `e2e/.outbox/` (gitignored, emptied per run) and tests open the links from there
(`waitForEmails`, `waitForTemplate`, `verificationLinkIn`, `passwordResetLinkIn` in
`e2e/browser/fixtures.ts`). Each test presents its own
client address to the API (`X-Forwarded-For`, API started with `TRUST_PROXY=1`), so the `auth`
rate limit (10 per 5 minutes per address) applies per test rather than to the whole suite.
