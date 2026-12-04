# ADR-0072: Email notifications, localized templates and signed one-click unsubscribe

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P8-06 (#74). Builds on P8-04 (notification infrastructure, ADR-0070) and P2-04
  (transactional email foundation, ADR-0021).
- **Owner questions:** ROADMAP decision #62 (all choices below are interim and reversible).

## Context

ADR-0070 left the email channel as a disabled stub behind `NotificationChannelAdapter`, with
preferences, dedupe, quiet-hour deferral, the `notifications.deliver` job and the
`notification_deliveries` record (the PRD's "EmailDeliveryRecord") already in place. ADR-0021 gave
the `Mailer` port, a shared accessible layout and dev/test transports (`log`, file `outbox`,
in-memory) — no real provider: choosing one is an owner decision. #74 asks for localized
reminder, report and milestone emails that respect preferences, template snapshot tests and signed
unsubscribe links.

## Decision

1. **Channel adapter.** `EmailChannelAdapter` (`modules/notifications/email-channel.adapter.ts`)
   replaces the stub. It is _available_ when `EMAIL_NOTIFICATIONS_SECRET` is configured (API and
   worker); in the worker additionally only when the mail transport hands mail on (`outbox`, a test
   transport, a future provider — **not `log`**, which would record "delivered" for mail that went
   nowhere). The API has no `Mailer`; there `available` only drives `notify()` and Settings. The
   worker's `NotificationsJobsModule` imports `MailModule`.
2. **Send rules** (checked at delivery, after quiet-hour deferral): deleted account → `skipped`
   `no_user`; unverified address → `skipped` `email_unverified`; the category's email preference
   turned off since the notification was raised (e.g. an unsubscribe during quiet hours) → `skipped`
   `preference_off`; **at most 6 notification emails per user per rolling hour** (counted from
   delivered email deliveries) → excess `skipped` `rate_limited` — the in-app copy stays; no
   batching. Then render and send: `PermanentMailError` (new, thrown by transports for refusals that
   retrying cannot fix; also the `Mailer`'s header-injection refusals) → `failed` `email_rejected`;
   any other error → `RetryableChannelError` `email_retry` (the job's 3 attempts with exponential
   backoff, then `failed`).
3. **Templates.** `notification-email.ts` renders server-side in the worker, in the profile language,
   from the stored message keys and parameters, on the ADR-0021 layout: HTML + plain text, subject =
   the title (line breaks collapsed), `lang`/`dir` (RTL for fa), inline CSS only, no remote images,
   fonts, scripts or tracking pixels, every string HTML-escaped by the layout. Titles and bodies use
   the Web Push table (`PUSH_TEMPLATES`, kept equal to the web app's `notifications.templates`); the
   email chrome (`notifications.email`) and category names (`notifications.categories`) are copies
   of the web messages kept equal by a parity test. An unknown key renders the generic title. One
   template name `notifications.email` for every category (producers add keys, not templates).
   The layout gained optional footer links.
4. **Unsubscribe.** Every email carries `List-Unsubscribe: <API_PUBLIC_URL/api/v1/notifications/
unsubscribe?token=…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), plus
   footer links to `/{locale}/auth/unsubscribe#token=…` and `/{locale}/settings/notifications`.
   `EmailMessage.headers` accepts only `List-Unsubscribe` / `List-Unsubscribe-Post`, never a line
   break. The **token** is `base64url(payload).base64url(HMAC-SHA256)`; the payload is
   `{v:1, u:userId, c:category, ch:"email", e:expiry}`, the MAC is keyed with
   `EMAIL_NOTIFICATIONS_SECRET` over a domain-separation prefix; verification is constant-time and
   refuses malformed, tampered, expired (**60 days**), other-channel, unknown-category and
   deleted-account tokens. Stateless: rotating the secret invalidates all outstanding links (the next
   email carries a fresh one). No new table, so **no migration**.
5. **Endpoints** (public, `@Public()`, rate-limit class `auth`, in the route-guard allow-list):
   `GET /notifications/unsubscribe?token=` checks and returns `{category, channel:"email"}`, changing
   nothing (mail scanners open links); `POST` (same query; body ignored, so the RFC 8058 form post
   and the confirm page both work; no session, so no CSRF token; the Origin check still applies to
   browsers) upserts that category's `email` preference to off. Idempotent; 400 `INVALID_TOKEN`
   otherwise, indistinguishable by cause. The web confirm page reads the token from the fragment,
   removes it from the address bar, shows what will stop and posts only on the user's click.
6. **Config.** `EMAIL_NOTIFICATIONS_SECRET` (base env, optional, ≥ 32 characters, no whitespace,
   wrapped so it never serialises or prints) and `API_PUBLIC_URL` (worker, origin only, https or
   http on loopback, default `http://localhost:4000`). The browser suite generates an ephemeral
   secret at start-up.
7. **Settings.** `GET /notification-preferences` adds `emailVerified`. The email column is enabled
   when email is available and the address verified; otherwise "Not available" or "Verify email
   first" with a note.
8. **Digest.** #74 does not require one: a daily digest per user time zone is a follow-up.

## Consequences

- With no real provider, production keeps the `log` transport and email stays unavailable at
  delivery (`channel_unavailable`) even when the secret is set; choosing a provider (and its
  bounce/complaint handling) is ROADMAP decision #62.
- Unsubscribe tokens appear in the one-click URL's query string; the API's access log records route
  patterns only, but reverse proxies must not log query strings either.
- Only the generated review produces notifications today; reminders (#75), milestones and inactivity
  emails reuse the same template with new keys.

## Alternatives considered

- **A stored token table** (revocable per token): rejected for now — more state, an export decision
  and a purge job for little gain; the secret rotation and 60-day expiry cover leaks.
- **Batching excess emails into a digest**: deferred with the digest follow-up; skipping keeps the
  in-app record and is simple to reason about.
- **List-Unsubscribe on the web origin**: Next.js pages cannot answer the RFC 8058 POST; the API is
  the natural target, hence `API_PUBLIC_URL`.
