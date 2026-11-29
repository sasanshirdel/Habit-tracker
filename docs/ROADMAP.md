# Roadmap

Derived from PRD §11. Each phase produces a working, tested, documented increment. Issues for every
phase are in [`backlog/BACKLOG.md`](backlog/BACKLOG.md) (`backlog/issues.json` is the machine-readable
source for creating GitHub Issues).

Status legend: ✅ done · 🟡 in progress · ⬜ not started

| Phase | Name                                       | Status       |
| ----- | ------------------------------------------ | ------------ |
| 0     | Product definition & repository foundation | 🟡 (this PR) |
| 1     | Application foundation                     | 🟡           |
| 2     | Authentication & user management           | 🟡           |
| 3     | Habit tracking core                        | 🟡           |
| 4     | Goals, tasks & planning                    | ⬜           |
| 5     | Focus & journal                            | ⬜           |
| 6     | Analytics & performance intelligence       | ⬜           |
| 7     | AI coach                                   | ⬜           |
| 8     | PWA & notifications                        | ⬜           |
| 9     | SaaS, billing & payments                   | ⬜           |
| 10    | Super admin & security hardening           | ⬜           |
| 11    | Accountability & advanced integrations     | ⬜           |
| 12    | Quality assurance & production launch      | ⬜           |

> Note on ordering: the PRD puts the admin identity in Phase 10, but plan/price/entitlement
> administration is needed in Phase 9. The backlog therefore schedules a **minimal admin
> identity + MFA + RBAC core** early in Phase 9's dependencies (issue "Admin identity foundation"
> is tagged `phase:10` but must be completed before Phase 9 admin endpoints). This is an open
> sequencing decision for the owner.

---

## Phase 0 — Product definition & repository foundation

**Deliverables:** architecture document, product requirements, initial information architecture, monorepo, development environment, Docker dev setup, env var docs, GitHub Actions baseline, coding standards, branch strategy, PR template, issue templates, initial ADRs, full backlog.

**Acceptance criteria:**

- [x] Repository builds (`pnpm build` — verified locally)
- [~] Development environment starts — API and web verified locally; `docker compose` **not verified** (no Docker in the build sandbox)
- [~] CI runs — workflow written and its steps verified locally; first GitHub run happens on the PR
- [x] Documentation available
- [x] No secrets committed

## Phase 1 — Application foundation

Next.js frontend and NestJS backend foundations, PostgreSQL + Prisma (first migration, DB health), Redis + BullMQ worker app, shared packages (types, validation, localization), design system (shadcn/ui, tokens, dark/light themes, fonts), responsive app shell & navigation, next-intl with fa/en + RTL/LTR, API conventions (errors, validation, pagination), OpenAPI docs, logging/request IDs, security headers, rate limiting, Playwright smoke tests, CI DB integration tests and security scanning.

**Acceptance:** both apps run · migrations work · shared packages compile · both languages render correctly (incl. RTL) · responsive layout works · CI passes.

## Phase 2 — Authentication & user management

Registration, login, sessions, email verification, password recovery, Google sign-in, profiles (avatar), preferences (language, timezone, theme), session management, account settings, data export and account deletion foundations. Security requirements implemented before protected functionality.

**Acceptance:** a user can register, verify, log in/out, recover a password, sign in with Google, manage profile/preferences/sessions; all protected endpoints reject unauthenticated/cross-user access (tested).

- P2-09 (#29) auth and settings UI: sign-up/sign-in/sign-out and page protection (ADR-0020), verify-email (ADR-0021), forgot/reset password (ADR-0022), Settings → Security (ADR-0023), Profile/Preferences (ADR-0024, avatar → #27), Your data (ADR-0025); server validation errors on the matching field and the session re-check on any 401 with return to the page after signing in (ADR-0027). Google sign-in UI belongs to P2-06.

## Phase 3 — Habit tracking core

Habit CRUD, categories, six habit types, schedule engine, schedule versioning, occurrence generation, completion logic, streaks/consistency, weekly matrix (desktop + mobile), habit details/history/heatmap, templates, guided onboarding. **Extensive unit and integration testing.**

**Acceptance:** deterministic, tested occurrence and streak calculations across timezones/DST/pauses; schedule edits never rewrite history; weekly matrix usable on mobile and in RTL.

- P3-01 (#31) habit domain model (ADR-0028): categories, habits (six immutable types), schedule versions with non-overlapping effective ranges, recorded occurrences (value or skip, unique per habit and local date; statuses computed), notes, pauses/vacations; owner-scoped repository, export section `habits`, purge by cascade. No routes yet (P3-06).
- P3-02 (#32) schedule engine (ADR-0029): pure package `@habit/habit-engine` — scheduled days (due / flexible / off / paused / inactive) and "N times per week/month" periods for any date range across versions, pauses/vacations, start/end/archive dates; weeks by week start, months Gregorian or Solar Hijri (in-repo conversion, tested against `Intl` for every day 2000–2099); "today" from an instant + IANA zone; table-driven + seeded property tests, 100 % branch coverage measured once.
- P3-03 (#33) schedule versioning (ADR-0030): `HabitScheduleService` (internal, no routes — P3-06) — an edit closes the version in effect the day before its effective date (default: the user's today in the profile time zone) and opens a new one, a version starting on that date is replaced in place, future-dated edits keep today's rules until then, edits before today are historical corrections (reason required, counted, audited, logged); one transaction under a row lock + optimistic `habits.version`; versions snapshot week start and calendar; interval anchor defaults to the effective date; append-only audit table `habit_schedule_changes` in the export.
- P3-04 (#34) occurrence status and completion (ADR-0031): pure `computeStatuses` in `@habit/habit-engine` — Completed / Missed / Due / Skipped / Paused / Not scheduled per day with progress against the version's target (at least / at most), grace days keep a day Due before it is Missed, "N times per period" habits judged per week/month (skips re-prorate the target); `HabitCheckInService` + routes `POST /habits/{habitId}/check-ins` (set / skip / clear a day; idempotent by client `operationId`, conditional by `expectedVersion`, no day after today in the profile time zone, only tracked days, archived habits read-only, under the habit's row lock) and `GET /habits/{habitId}/statuses`; append-only `habit_check_ins` log in the export; table-driven + property tests, integration tests on PostgreSQL incl. concurrency.
- P3-05 (#35) streaks and consistency (ADR-0034, [`docs/metrics.md`](metrics.md)): pure `computeMetrics` in `@habit/habit-engine` over P3-04's statuses — current / longest / historical streaks in completed occurrences (scheduled days, or weeks/months for frequency habits; open, skipped, paused and unscheduled days transparent), completion rate `completed ÷ (completed + missed)`, weekly and monthly consistency in the user's week start and calendar (Solar Hijri months); history bounded to 1,830 days (`history.complete`, `truncated` runs); `GET /habits/{habitId}/metrics?from&to` (≤ 366 days, default last 365); golden JSON datasets + seeded property tests + integration tests on PostgreSQL.
- P3-06 (#36) habits API (ADR-0032): `/habits` — list (active by default; `status=archived|deleted`, `categoryId`, cursor pages in the user's order), create all six types with the first schedule version, get, edit metadata and start/end dates (refused when recorded days would fall outside), archive / restore, soft delete + undelete within 30 days (daily purge job `habits.deleted-purge`), reorder (every active habit once, serialised under a per-user advisory lock), schedule changes over HTTP (P3-03 rules); `/habit-categories` — list, create, rename/recolour, reorder, delete (refused with `CATEGORY_NOT_EMPTY` while habits use it); optional `expectedVersion` on every write (no-op writes never conflict); archive/restore/delete/date changes under the habit row lock shared with check-ins; cross-user matrix test for every route. No web UI (P3-07).
- P3-07 (#37) weekly habit matrix, desktop (ADR-0035): `/{locale}/habits` — rows = active habits, columns = the week in the account's week start and calendar (Solar Hijri + Persian digits for fa); one-tap yes/no, a value editor for amounts and `h:mm` durations with Skip/Clear, optimistic check-ins with per-cell rollback and localized errors, week navigation, per-habit streak and 30-day %, frequency period progress, week summary, category filter, create/edit dialog (six types, schedules, start date, category, colour, icon, grace days), archive/restore/delete; WAI-ARIA grid with roving tabindex (arrows mirrored in RTL); one batched read `GET /habits/week` (five queries for any number of habits, ≤ 500); `habit-*` colour tokens and a `Popover` primitive; component, integration and Playwright tests (en, fa, 40-habit timing, 390 px).
- P3-08 (#38) mobile habit experience (ADR-0036): below `md` (768 px) `/{locale}/habits` renders a phone layout instead of the matrix (JS switch via `matchMedia` + `useSyncExternalStore`, one layout in the DOM) — a week strip (selected day, today marker, per-day progress, Solar Hijri + Persian digits for fa) with previous/next buttons and a pointer-event swipe mirrored in RTL, one card per habit for the selected day (one-tap toggle, value bottom sheet reusing the matrix editor, Skip/Clear/Edit/Archive/Delete menu, streak, 30-day % or period progress, 7-dot mini-week), a New habit button beside the category filter, full-screen create/edit dialog; every control ≥ 44 px; component tests and Playwright journeys at 360×740 and 390×844 in en and fa (no page overflow, touch-target sizes).
- P3-09 (#39) habit detail page (ADR-0037): `/{locale}/habits/{habitId}` (linked from the matrix row name and menu and the phone card) — header (name, icon/colour, type + target, schedule in words, category, active/archived, Edit/Archive/Restore/Delete), stat tiles (current/longest streak, completion %, completions; window 30/90/365 days), a month history calendar in the user's calendar and week start (Solar Hijri + Persian digits for fa) where today and past days open the matrix's editors (refusal rules kept), an accessible 12-month heatmap (ARIA grid, one tab stop, arrows mirrored in RTL, patterns + legend + summary, never colour alone), weekly/monthly trends as plain SVG with data tables, private notes, recent activity and a related-goal placeholder (Phase 4); the dialog now edits the description. New API: `/habits/{habitId}/notes` (CRUD over the existing `habit_notes`, owner-only, ≤ 1000 per habit) and `GET /habits/{habitId}/activity` (merged from existing logs); no migration. Component tests, API unit + integration tests, Playwright journeys in en and fa (incl. 360 px).
- P3-10 (#40) habit templates and guided onboarding (ADR-0038): a versioned, code-defined template library in `@habit/shared-validation` (8 categories, 29 templates, en + fa, each validated against `habitCreateSchema`; no personal data), `GET /habit-templates` (cacheable) and `POST /habits/from-templates` (1–10 customised habits in one transaction, categories by name reused or created, idempotent by `operationId` via the additive `habit_batch_operations` receipts table); web: a template library dialog (category chips, search) that opens the habit dialog prefilled for customising, and a skippable four-step onboarding (focus areas, time per day, time of day, editable 3–5 habit starter routine) in place of the empty habits screen, remembered per device. Shared/API/component tests, API integration tests, Playwright journeys in en and fa and at 360 px. **With this item Phase 3 is complete once merged** (owner-decision follow-ups #18–#28 stay open as listed).

## Phase 4 — Goals, tasks & planning

Goals + milestones + progress, tasks + subtasks + checklists + recurrence, list/calendar/kanban views, Eisenhower matrix, daily/weekly planner, time blocking, conflict detection, reviews, habit/goal/task relationships.

## Phase 5 — Focus & journal

Pomodoro/focus sessions linked to tasks/goals, focus analytics, quick capture, journal with tags and search, voice-to-text, optional mood/energy/stress records; journal private by default.

## Phase 6 — Analytics & performance intelligence

Deterministic metrics engine and snapshots, performance dashboard, habit/goal/task/focus analytics, heatmaps, comparative analytics, evidence-based insight detection with confidence levels, recommendation lifecycle, improvement experiments, weekly/monthly reviews.

## Phase 7 — AI coach

Provider abstraction, model/provider configuration, conversations, context retrieval with privacy controls, structured outputs, controlled tool calling with authz, analytics Q&A, goal breakdown, habit and planning suggestions, confirmation workflows, usage/cost tracking and quotas, prompt versioning.

## Phase 8 — PWA & notifications

Manifest, service worker, install experience, IndexedDB storage, offline check-ins and task updates, sync queue with idempotency and conflict resolution, web push, in-app and email notifications, preferences (quiet hours, channels), documented offline/iOS limitations.

## Phase 9 — SaaS, billing & payments

Configurable versioned plans and prices, centralized entitlement service, subscription lifecycle, payment adapter interface, Iranian and international adapters, webhook verification/idempotency, reconciliation, customer billing portal, coupons, refunds, billing history, subscription administration.

## Phase 10 — Super admin & security hardening

Dedicated owner identity and secure bootstrap, separate admin auth, MFA (passkeys/TOTP/recovery codes), RBAC, step-up, admin dashboard (users, subscriptions, payments, AI, content, support, system health), audit logs, security monitoring, authorization review.

## Phase 11 — Accountability & advanced integrations

Accountability invitations, partner relationships, shared-progress permissions, encouragement, Google Calendar and Google Tasks integrations, integration framework, advanced reporting.

## Phase 12 — Quality assurance & production launch

Functional, integration, E2E (all 15 PRD journeys), security, performance, accessibility, localization, mobile, offline and payment-sandbox testing; observability and alerting; backup restoration testing; staging/production environments; deployment rehearsal; legal/privacy review; launch checklist.

---

## Outstanding decisions (owner input needed)

1. **Default locale** for `/` and new users: `fa` or `en`? Interim `en` — one constant, `defaultLocale` in `packages/localization/src/locales.ts`; it is only the fallback after the `NEXT_LOCALE` cookie and `Accept-Language` (P1-10).
2. **Product name / domain** (PRD: TBD) — affects cookies, emails, PWA manifest.
3. **Hosting / deployment target** (region matters for Iranian users and payment providers) and secret manager.
4. **Payment providers**: which Iranian gateway(s) and which international provider (subject to eligibility — PRD §3.14).
5. **AI provider(s)** and data-processing constraints.
6. **Admin sequencing** (see note above) and whether `apps/admin` is a separate deployment from day one.
7. **Redis vs Valkey** for production (licensing).
8. **Calendar display** for Persian users (Solar Hijri default?). Since P2-07 (ADR-0024) the calendar and the first day of the week are **user preferences**; interim defaults for new accounts come from the registration language — `fa` → Solar Hijri + Saturday, `en` → Gregorian + Monday (`packages/localization/src/calendar.ts`). Open: confirm these defaults (Sunday for `en`?).
9. **Repository visibility**: PRD says private initially — confirm current GitHub visibility.
10. **Overview URL**: ARCHITECTURE §7 maps both the dashboard and the public landing page to `/{locale}`. Interim (P1-11, kept in P2-09): landing at `/{locale}` with **Create an account** / **Sign in**, Overview at `/{locale}/overview` (`appHomeHref`); a signed-in visitor opening sign-in is sent to the overview, the landing page itself makes no session call. Options for the owner: keep; redirect signed-in visitors from `/{locale}` (costs a session check per landing visit); or swap (dashboard at `/{locale}`, landing elsewhere). ADR-0020. Since ADR-0033 the landing page is the full marketing page (still no session call).
11. **Web route protection** (ADR-0019 #1 → ADR-0020): client-side `AuthGate` for now; a server-side check needs the API under the web origin — decide with the deployment target (#3).
12. **Email provider and sender** (ADR-0021): only development transports exist (log / local file outbox), so **no real email is sent**. Choose a provider (SMTP or HTTP API; deliverability to Iranian and international inboxes), the sending domain (SPF/DKIM/DMARC) and `MAIL_FROM` — tied to #2 and #3. Also open in ADR-0021: unverified users may sign in (interim), link lifetime 24 h, resend limits, the "someone tried to register with your address" notice.
13. **Password recovery policy** (ADR-0022): reset links live 30 minutes (newest only), reset requests are limited to 1/min and 5/h per address (silently), a reset signs out every device, does **not** sign in automatically, marks the address verified, and always emails a "password changed" notice. All interim and reversible.
14. **Session metadata and security-event retention** (ADR-0023): sessions show only browser family, OS family and device class (no IP address, no approximate location — location needs a GeoIP choice); security events kept 180 days, ended sessions 30 days, purged per account on write and daily for every account by the scheduled `identity.retention-cleanup` job (ADR-0026, 23:45 UTC); failed sign-ins are not recorded per account. All interim and reversible.
15. **Profile and preferences** (ADR-0024): avatar upload waits for an object-storage choice (tied to #3); the header language switcher changes only the view in this browser (the stored language changes in Settings → Preferences) and sign-in does not move users to their stored language; theme can flash once on a new browser until the API shares the web origin (#11). Interim and reversible.
16. **Data export and account deletion** (ADR-0025): restore window **30 days** (then hard delete, address freed); export is a synchronous JSON download (no CSV, no emailed link — an async job with an expiring link waits for object storage, #3); the purge job `identity.account-purge` runs **daily at 23:30 UTC** (03:00 Tehran) from a BullMQ job scheduler the worker registers (ADR-0026; time interim); a lost confirmation email leaves no self-service restore link (admin restore: Phase 10); no "account restored" notice; export/deletion limited to 10/h per user. All interim and reversible.
17. **Recurring jobs** (ADR-0026): BullMQ job schedulers registered by every worker replica (one run per schedule, at least once, idempotent handlers); cron in UTC; daily account purge 23:30 UTC and identity retention clean-up 23:45 UTC (03:00/03:15 Tehran); expired emailed-link tokens are now deleted after expiry; failed runs are only logged and kept in the failed set until monitoring exists (P10-12, P12-05). Interim and reversible; `JOB_SCHEDULES_ENABLED=false` hands scheduling to the deployment.
18. **Habit model** (ADR-0028): only `frequency` habits use "N times per week/month" (and always do); negative habits count whole lapses against an "at most" target; supported dates 2000-01-01..2099-12-31; values up to 1,000,000 with 3 decimals, durations in whole seconds; grace days 0..7 (meaning set by P3-05); deleted habits are soft-deleted (restore window → P3-06: **30 days**, see #22); deleting a category moves its habits to "uncategorised" (P3-06) — **not adopted in P3-06: deleting a used category is refused for now, see #22 item 2**. Interim and reversible.
19. **Schedule engine** (ADR-0029): ~~snapshot the user's week start and calendar on each schedule version in P3-03~~ — **interim-decided in P3-03 (ADR-0030): adopted as recommended** (each version stores the settings it was written with; existing versions backfilled from preferences; reversible); "N times per period" targets prorated in partial periods (`ceil(N × active days / period days)`); monthly "31" only in 31-day months (`-1` = last day); Solar Hijri months for Solar Hijri users; the archive day is not tracked and restoring reschedules the archived gap; no coverage tooling in CI yet. Interim and reversible.
20. **Schedule versioning** (ADR-0030): historical corrections are owner-only, back to the habit's start, need a reason (≤ 500 characters), have no time limit and may re-judge recorded days (counted in the audit trail) — alternatives: a window, refusing when records are affected, or a paid entitlement; a version starting on the effective date is replaced in place (same-day rule); an edit keeps later planned versions; archived habits may change schedule; interval anchor defaults to the effective date. Interim and reversible.
21. **Occurrence statuses and check-ins** (ADR-0031): grace days = days a scheduled day stays Due (late check-ins count) before it is Missed; negative / "at most" habits need an explicit check-in (no record ≠ 0 lapses) and are Missed as soon as the limit is exceeded; values may be recorded on unscheduled and paused days without changing their status (frequency completions on paused days count); skips only on scheduled, not paused days, and a skip re-prorates a frequency period's target; past days editable back to the habit's start with no time limit (logged), archived habits read-only; "today" strictly in the profile time zone; check-in log kept with the habit; status reads ≤ 366 days. Interim and reversible.
22. **Habits API** (ADR-0032): (1) deleted habits restorable for **30 days**, then erased by the daily `habits.deleted-purge` job (23:55 UTC / 03:25 Tehran); (2) deleting a category that active or archived habits use is **refused** (409 `CATEGORY_NOT_EMPTY`) — alternative: move them to uncategorised in the same transaction (ADR-0028 #5, a service change only); deleted habits in it are detached; (3) colour palette for habits and categories: slate, red, orange, amber, yellow, lime, green, teal, cyan, sky, blue, indigo, violet, purple, pink, rose (icons stay free tokens until P3-07); (4) moving a habit's start earlier adds tracked days judged by its first version without a reason — alternative: treat it as a historical correction; moving the start later or the end earlier is refused when recorded days would fall outside; (5) reorders send the complete active list and do not bump `version` (last whole order wins); (6) `goalId` accepted only as `null` until goals exist (Phase 4); (7) no limit on active habits until plans exist (Phase 9). Interim and reversible.
23. **Streaks and consistency** (ADR-0034, `docs/metrics.md`): (1) streaks count completed occurrences — scheduled days, or weeks/months for frequency habits — and open (Due today / within grace, period in progress), skipped, paused and unscheduled days neither break nor extend them; (2) "at most" habits still need an explicit check-in (#21 item 2) and exceeding the limit breaks the current streak at once, even today; (3) frequency completion rate counts completions up to each period's target (no carry-over); (4) streaks look back at most 1,830 days (longer ones reported `truncated`); (5) weekly/monthly series use the user's current week start and calendar; (6) default metrics window = last 365 days; (7) no aggregated metrics endpoint for all habits yet (P3-07 may need one for the matrix). Interim and reversible.
24. **Landing page** (ADR-0033): interim choices to confirm — (1) the copy and the claims (features described as what the product is built around, with an FAQ answer saying the habit screens roll out during early access; roadmap items shown as "Coming soon"); (2) "Free while in early access" with no prices (ties to #4); (3) the landing palette (dark from the reference's tone, light gold `#8A6420` like the app) and Geist + Instrument Serif on the landing page only (the app keeps Inter) — or adopt them app-wide; (4) the brand mark (three rising tiles, a placeholder until #2 settles the name); (5) the hero shows a still 3D frame on software renderers and slow devices and for reduced motion; (6) the example habits in the marquee and the sample figures in the mockups.
25. **Weekly habit matrix** (ADR-0035): (1) the per-habit % is the completion rate of the **last 30 days** (rolling), not of the shown week; (2) the week summary counts the week's future scheduled days (progress through the week) and leaves monthly frequency periods out; (3) week navigation stops at the current week; (4) the start date uses the browser's native (Gregorian) date picker with the Solar Hijri date echoed for fa accounts — a Solar Hijri picker is a follow-up; (5) deleting asks for confirmation, deleted habits are restorable only through the API for now (no "recently deleted" screen); (6) the 16 habit colour shades (`habit-*` tokens) and the 16 icons offered; (7) one matrix read returns at most 500 active habits. This also answers #23 item 7: the matrix uses one aggregated read, `GET /habits/week`. Interim and reversible.
26. **Mobile habit experience** (ADR-0036): (1) the phone layout replaces the matrix below 768 px (`md`); tablets ≥ 768 px keep the matrix; (2) swipe direction: content follows the finger — LTR swipe left = next week, RTL swipe right = next week — with a 48 px threshold; (3) the chosen weekday is kept across weeks, a past week otherwise opens on its last day; (4) cards list every active habit for the selected day in the user's order, unscheduled ones included (no hiding or sorting by status yet); (5) no week-summary card on phones (per-day progress in the strip and the day header instead); (6) New habit sits beside the category filter, not in a floating button (it covered the cards' action buttons). Interim and reversible.
27. **Habit detail page** (ADR-0037): (1) at most 1000 notes per habit; notes of archived habits are read-only; a deleted note is erased at once (and leaves the activity log); (2) the activity log lists only check-ins that changed a day, schedule changes, and notes by creation (note edits are not listed); (3) the "Completions" tile counts the selected window, not all time; (4) stats windows 30 / 90 / 365 days (no calendar-year option); (5) note dates use the browser's native Gregorian date picker, as the matrix's start date; (6) no aggregated detail endpoint — the page composes five small reads; (7) the related goal is a placeholder until goals (Phase 4). Interim and reversible.
28. **Habit templates and onboarding** (ADR-0038): (1) the template library is static, versioned code data (8 categories, 29 templates, en + fa) — no table and no admin editing until the admin content area; (2) adding goes through the atomic batch `POST /habits/from-templates` (≤ 10 items; categories reused by name or created; idempotency receipts kept, not exported, erased with the account); (3) starter routine of 3 / 4 / 5 habits by time budget, suggested times morning 07:30 / evening 20:30 (templates with their own time keep it); (4) onboarding is offered only while the user has no active habits and is remembered per device (`localStorage`) — no server field, so it may show once more on another device; (5) template copy to be reviewed by a native Persian editor. Interim and reversible.
