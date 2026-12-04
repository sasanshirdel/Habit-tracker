# ADR-0071: Web Push notifications on `node:crypto`

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P8-05 (#73). Builds on P8-04 (notification infrastructure, ADR-0070) and P8-01 (PWA and
  service worker, ADR-0067).
- **Owner questions:** ROADMAP decision #61 (all choices below are interim and reversible).

## Context

ADR-0070 left the push channel as a disabled stub behind `NotificationChannelAdapter`, with the
`notifications.deliver` job, quiet-hour deferral and `notification_deliveries` already in place. Web
Push needs: VAPID keys (RFC 8292), payload encryption (RFC 8291 `aes128gcm`), browser
subscriptions, delivery and its failure handling, a service-worker `push` / `notificationclick`
handler and a settings UI. The common library (`web-push`) would add a dependency with its own
transitive tree for ~250 lines of standard crypto that Node ships.

## Decision

### 1. No dependency: RFC 8291 + RFC 8292 on `node:crypto` (`apps/api/src/push/`)

- **Encryption:** an ephemeral P-256 key pair per message, ECDH with the subscription's `p256dh`,
  HKDF-SHA-256 keyed with its `auth` secret (`WebPush: info`, `Content-Encoding: aes128gcm` /
  `nonce` info strings), AES-128-GCM over `payload ‖ 0x02`, one record, header
  `salt(16) ‖ rs=4096 ‖ idlen=65 ‖ as_public`. The `p256dh` key is checked to be an uncompressed
  point **on the curve** before use (RFC 8291 §7).
- **VAPID:** ES256 JWT `{aud: <push service origin>, exp: now + 12 h, sub}` signed with
  `crypto.sign(…, { dsaEncoding: 'ieee-p1363' })`, which yields JOSE's raw `r ‖ s` directly (no DER
  unwrapping); cached per push-service origin until 1 h before expiry. Header
  `Authorization: vapid t=<jwt>, k=<public key>`.
- **Request:** `POST` with `Content-Encoding: aes128gcm`, `TTL: 86400`, `Urgency: normal`, `Topic`
  (the notification id without dashes, so an undelivered repeat is replaced), `redirect: 'manual'`,
  a 10 s timeout. The response body is drained and never read or logged.
- **Tests:** the RFC 8291 Appendix A vector byte for byte; JWT shape and signature checked with
  `crypto.verify`; a receiver-side decryptor (`push/testing.ts`, tests only) decrypts real sends.

### 2. Configuration (`apps/api/src/config/push-env.ts`)

`VAPID_PUBLIC_KEY` (87-char base64url point), `VAPID_PRIVATE_KEY` (43-char base64url scalar,
wrapped in `VapidPrivateKey` like `AiSecret`: never serialises or prints), `VAPID_SUBJECT`
(`mailto:` or `https:`). **All three or none**; none = push unavailable (API reports
`available: false`, the UI says "Not available"). At start-up the pair is checked to belong together
(`d·G = public point`); a mismatch stops the process naming the variables only. Read by the API
(public key, availability) and the worker (signing). `pnpm --filter @habit/api push:vapid-keys`
prints a new pair. **No key is committed**: tests and the browser suite generate ephemeral pairs at
runtime. `PUSH_TEST_ENDPOINT_ORIGIN` adds one extra push-service origin (http allowed) and is refused
unless `NODE_ENV=test` (integration tests' local fake push service).

### 3. Endpoint allow-list (SSRF)

The endpoint is a URL the browser hands us and the server later POSTs to. Accepted only when https on
the default port, without credentials or fragment, ≤ 1024 characters, on a known push service:
`fcm.googleapis.com`, `web.push.apple.com`, `*.push.services.mozilla.com`, `*.notify.windows.com`,
`*.push.apple.com`. Checked when stored **and again before every send**; redirects are never
followed. Anything else: 400 `VALIDATION_FAILED` (`body.endpoint`, `push_service_not_allowed`).

### 4. Data: `push_subscriptions` (migration `20261223090000_push_subscriptions`, additive)

`user_id` (FK, cascade), `session_id` (FK to `user_sessions`, cascade), `endpoint` (unique, CHECK
length and scheme), `p256dh` / `auth` (CHECK base64url lengths), coarse `client_browser / os /
device` (the existing enums; no raw user agent), `created_at`, `updated_at`, `last_success_at`,
`failure_count` (≥ 0), `disabled_at`. At most 20 per user (subscribing beyond drops the oldest).

- **Bound to its session.** A push goes only to subscriptions whose session is active (not revoked,
  not expired); ended ones are deleted at the next send or device list, and with the session by the
  retention clean-up. Sign-out, "sign out other sessions", password reset and account deletion
  therefore stop push without extra hooks into the identity module. The web client also unsubscribes
  before signing out (best effort, 3 s bound).
- **Upsert by endpoint.** The same browser subscribing again — also after another account used it —
  moves the row to the current user and session and clears its failures.
- **Export:** included in the `notifications` section as **metadata only** (`client`, push-service
  host, dates, failure count, disabled) — never the endpoint (a capability URL) or the keys.
  **Deletion:** cascades from `users`.

### 5. API (`/api/v1/push`, signed in, owner-scoped, CSRF on writes)

| Route                                  | Purpose                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `GET /push/public-key`                 | `{ available, publicKey }`                                                  |
| `GET /push/subscriptions`              | the user's devices (`current` marks this session's); never endpoint or keys |
| `POST /push/subscriptions`             | `PushSubscription.toJSON()`; upsert; 400 allow-list / bad key; 503 no keys  |
| `POST /push/subscriptions/unsubscribe` | `{ endpoint }` in the **body** (kept out of URLs and access logs); 204      |
| `DELETE /push/subscriptions/{id}`      | 204; another user's → 404                                                   |

### 6. Delivery (`PushChannelAdapter`, run by `notifications.deliver`)

The adapter is available when the keys are configured; `notify` then queues a push delivery
(deferred past quiet hours, ADR-0070). The payload (`PushPayload`, ≤ 3000 bytes) is **rendered on the
server** in the profile language from the same message keys as the in-app centre (copies in
`push-payload.ts`, kept equal to the web app's `notifications.templates` by a unit test; an unknown
key → the generic title): `{v, id, title, body, url: /<locale><link>, lang, dir}`. It carries no
journal text, e-mail address or other content beyond what the producer chose for a lock screen.

Per device: 2xx → `last_success_at`, failures reset; **404 / 410** (or an endpoint no longer
allowed) → the subscription is **deleted**; **429 / 5xx / network** → retry; **413** → logged,
`failed` `payload_too_large`; other refusals → `failed` `push_rejected`. Each failure counts; after
**5 in a row** the subscription is disabled until the browser subscribes again. The delivery is
`delivered` if any device accepted (failed devices are not retried, so no device gets a duplicate);
otherwise a retryable failure throws `RetryableChannelError`: the delivery stays `queued` and the job
retries with its exponential backoff (3 attempts, 30 s base), recorded `failed` after the last;
no device → `skipped` `no_subscription`. `NotificationChannelAdapter.send` may now return
`{ status, reason }` (ADR-0070 adapters returning nothing still mean delivered). Logs carry the push
service host, status and counts — never the endpoint, keys or payload.

### 7. Service worker (`public/sw.js`, still hand-written)

`push`: parse the JSON payload; show `title`, `body`, icon/badge `/icons/icon-192.png`, `tag` = the
notification id (a repeat replaces), `lang` / `dir`, `data.url`. An unreadable push still shows a
generic notification (Chrome requires `userVisibleOnly`). `notificationclick`: close; the path is
kept only when it is a same-origin path (else `/`); focus a window already on it, else focus and
navigate an open window of the app, else open one. Tested with the fake-`self` harness.

### 8. UI (Settings → Notifications)

"Enable push on this device" asks for permission **only on the click**, waits for the service
worker, subscribes with the server key (replacing a subscription made with another key) and posts
it. States: not available (server), unsupported browser, **iPhone/iPad outside the Home Screen app**
(push needs the installed app, iOS 16.4+), permission blocked, on. A device list (browser on OS,
"This device", added date, paused) with Remove (this device also unsubscribes locally). The matrix's
push column is enabled when the server reports push available. fa/en, RTL/LTR, logical CSS, 44 px.

### 9. CSP

No change: subscribing talks to the browser's push service natively (not via `connect-src`), the API
is already in `connect-src`, and the service worker is same-origin.

## Consequences

- The browser suite runs its API with an ephemeral VAPID pair, so push is "available" there; it
  stubs `PushManager` (headless Chromium has no push service). Real delivery is covered by
  integration tests against a local fake push service that decrypts the body and verifies VAPID.
- #74 (email) plugs in the same way: adapter + `ChannelSendResult` + `RetryableChannelError`.
- Rotating VAPID keys invalidates existing subscriptions at the push services (403 / 410); users
  re-enable push. Key rotation procedure is an owner decision (ROADMAP #61).

## Alternatives considered

- **`web-push` package** — saves ~250 lines; rejected (new dependency and tree for standard crypto).
- **`aesgcm` (draft) encoding** — legacy, not needed by current browsers. Rejected.
- **Subscriptions independent of sessions** — would keep pushing to a browser after sign-out
  unless the client unsubscribes reliably. Rejected for privacy.
- **`DELETE /push/subscriptions?endpoint=`** — puts a capability URL in access logs. Rejected for
  `POST …/unsubscribe` with a body.
