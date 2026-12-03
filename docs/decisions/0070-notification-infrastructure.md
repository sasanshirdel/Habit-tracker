# ADR-0070: Notification infrastructure, in-app notifications and preferences

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P8-04 (#72). Builds on P1-03 (queues, ADR-0026), P2-07 (profile time zone), P2-10 (export and deletion, ADR-0025).
- **Owner questions:** ROADMAP decision #60 (all choices below are interim and reversible).

## Context

The PRD (§3.9) asks for habit, task, goal, focus, milestone and inactivity reminders plus weekly and
monthly reports, on three channels (in-app, Web Push, email), with preferences for quiet hours, time
zone, frequency, categories and channels. Phase 8 splits this: P8-04 builds the infrastructure, the
in-app channel and the preferences; Web Push (#73), email notifications and templates (#74) and the
reminder producers (#75) come next. The infrastructure must let those plug in without reworking it.

## Decision

### 1. Data model (migration `20261222090000_notifications`, additive)

| Table                      | Shape                                                                                                                                                                                                                                                                                       | Export   | Deletion           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------ |
| `notifications`            | user FK, `category` (CHECK), producer `type`, `title_key` / `body_key` (message keys, **never rendered text**), `params` (JSON object; strings ≤ 200 chars and numbers), `link` (in-app path, CHECK), `dedupe_key` (unique per user), `created_at`, `read_at`, `dismissed_at`, `expires_at` | included | cascade from users |
| `notification_preferences` | `(user, category, channel)` primary key, `enabled`; a missing row means the default                                                                                                                                                                                                         | included | cascade            |
| `notification_settings`    | one row per user: quiet hours on/off, start and end as minutes after local midnight (CHECK 0..1439, start ≠ end)                                                                                                                                                                            | included | cascade            |
| `notification_deliveries`  | one row per `(notification, channel)`: `queued / delivered / skipped / failed`, `reason`, `scheduled_for`, `attempted_at`; direct user FK and notification FK                                                                                                                               | included | cascade (both FKs) |

Storing keys and parameters means a notification is shown in the language the user reads it in, also
after they switch language. The web app resolves `titleKey` / `bodyKey` under
`notifications.templates`; a key the running app does not know shows a generic "Notification" title,
never the raw key. Links are relative in-app paths without the locale (`/reviews`), validated by
`notificationLinkSchema` and a database CHECK (no scheme, host, `//`, `..`, query or fragment), so a
notification can never be an open redirect.

The time zone is **not copied**: quiet hours are read in the profile time zone
(`user_preferences.timezone`), so changing it in Settings → Preferences moves quiet hours with it.

### 2. Categories, channels and defaults

Categories follow the PRD: `habits`, `tasks`, `goals`, `focus`, `milestones`, `inactivity`, `reports`.
Channels: `in_app`, `push`, `email`. Defaults: **in-app on** for every category, **push and email
off** (opt-in once they exist). Push and email preferences can already be stored; the API reports each
channel's `available` flag (false for push and email in this phase) and the UI disables those columns
with "Coming soon".

### 3. `NotificationService.notify` — the one producer entry point

1. Validate the producer input (`notificationInputSchema`: category, type, keys, params, link,
   dedupe key).
2. Resolve the category's channel toggles. **No channel on → nothing is stored** (`disabled`).
3. Insert the notification with `INSERT … ON CONFLICT DO NOTHING` on `(user_id, dedupe_key)`
   (`createManyAndReturn` + `skipDuplicates`): a second notify with the same key stores nothing
   (`duplicate`), also under concurrency and also after the first was dismissed (it is kept until the
   purge). A `null` dedupe key never de-duplicates.
4. If in-app is off but another channel is on, the row is stored **already dismissed** (it is the
   parent of the other deliveries and holds the dedupe key) and never appears in the centre.
5. One delivery row per enabled channel: in-app `delivered` at once; a channel whose adapter is not
   available `skipped` (`channel_unavailable`); an available channel `queued` with a
   `notifications.deliver` job (job id `notification-delivery-<id>`, so a retry never enqueues twice)
   delayed to the **end of quiet hours**. A failed enqueue marks the delivery `failed`
   (`queue_unavailable`). **Quiet hours never hold back in-app.**
6. Logs carry category and channels only — never titles, parameters or links.

### 4. Channel adapters

`NotificationChannelAdapter { channel; available; send(message) }`, provided as one list
(`NOTIFICATION_CHANNEL_ADAPTERS`). In-app is the stored row (no-op `send`). Push and email are
**disabled stubs** (`available = false`, `send` rejects with `ChannelUnavailableError`). #73 and #74
replace a stub with a real adapter; the service, the job and the deliveries table stay the same. The
`notifications.deliver` handler re-checks the delivery is still `queued` and the adapter still
available, so it is idempotent and a channel switched off between enqueue and run is `skipped`.

### 5. Quiet hours

`[start, end)` in local wall-clock time of the profile zone; `start > end` crosses midnight (22:00 →
07:00). The end instant comes from `zonedInstant` (habit-engine, ADR-0044 rules), so a DST change in
the window is handled and a skipped end time moves forward by the gap. Start equal to end is refused
(400). Default: off, with 22:00 → 07:00 offered.

### 6. API (all signed in, owner-scoped, CSRF on writes; validated by `@habit/shared-validation`)

| Route                                    | Purpose                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `GET /notifications?unread&limit&cursor` | newest first, keyset cursor; dismissed and expired left out; `unreadCount` |
| `GET /notifications/unread-count`        | polled by the bell                                                         |
| `POST /notifications/{id}/read`          | idempotent (first read time kept); someone else's → 404                    |
| `POST /notifications/read-all`           | `{ updated }`                                                              |
| `DELETE /notifications/{id}`             | dismiss (204, idempotent)                                                  |
| `GET` / `PUT /notification-preferences`  | matrix, channel availability, quiet hours, time zone; partial `PUT`        |

No client can create a notification: only server-side producers call `notify`.

### 7. Retention

Notifications expire **90 days** after creation unless the producer sets `expiresAt`. A daily purge
(`notifications.purge-daily`, **01:05 UTC** — minute 5 is used by no other job) deletes expired ones
and those **read or dismissed more than 30 days ago**; deliveries cascade. Batched, idempotent, logs
counts only.

### 8. Producers in this item

- **Generated reviews** (P6-06): after the hourly generation stores a non-empty weekly or monthly
  review, one `reports` notification per kind for the newest period (`review.weekly_ready` /
  `review.monthly_ready`, link `/reviews`, dedupe `review:<kind>:<periodStart>`). Best effort: a
  failure is logged and never fails the generation. Catch-up runs raise one notification per kind, not
  one per period.
- **Tests** act as the producer otherwise (unit tests call `notify`; the browser suite inserts rows
  for its own account, like the generated-reviews suite does). Reminders are #75.

### 9. UI

A bell in the banner (signed in only) links to `/{locale}/notifications` and shows the unread count
in the locale's digits (capped at 99+); it polls every 60 s and on window focus (TanStack Query; no
websockets, no service-worker push). The centre lists newest first with All / Unread, Mark as read,
Mark all as read, Dismiss, Open (marks read) and Load more; an empty state. Settings → Notifications
holds the category × channel matrix (each checkbox saves at once) and quiet hours (native time
inputs). fa/en with RTL/LTR, logical CSS, 44 px targets.

## Consequences

- #73 / #74 add an adapter, a channel-specific setting (subscription, address) and templates; they do
  not change `notify`, the tables or the API shape.
- #75 adds producers (reminders) and probably a "frequency" setting; the PRD's frequency preference is
  **deferred** to it, since it only applies to reminders.
- Because the row is stored even when only push/email is on, the dedupe key always holds for a
  category with any channel on.
- Rows stored with an unknown key (an older app version reading a newer producer) still render.

## Alternatives considered

- **Rendered text in the row** — simpler to show, but stale after a language change and duplicates
  copy across locales. Rejected.
- **One JSON column of preferences on `user_preferences`** — fewer tables, but no CHECKs per category
  and channel, and harder to extend per channel. Rejected.
- **Websockets / server-sent events for the badge** — needs sticky connections and more
  infrastructure for a count that is fine a minute late. Polling chosen; push arrives with #73.
- **Always store in-app, ignoring the in-app toggle** — would make the in-app column meaningless.
  Rejected.
