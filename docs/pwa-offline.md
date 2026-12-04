# Offline use, sync, notifications and platform limitations

Backlog P8-08 (#76). What the installable web app does without a connection, how changes made
offline reach the server, what stays on the device, how notifications behave on each platform, and
what does not work yet. Part 1 is for people using the app (the in-app copy is **Settings → Offline
and devices**, `/{locale}/settings/offline`); part 2 is for whoever deploys it. Every statement
here describes the current code; the decisions behind it are ADR-0067 (PWA), ADR-0068 (offline
queue), ADR-0069 (sync), ADR-0070 (notifications), ADR-0071 (Web Push), ADR-0072 (email) and
ADR-0073 (reminders). Their open owner questions are ROADMAP decisions #57–#63.

## Part 1 — Using the app

### Installing

- **Android and desktop Chrome / Edge (Chromium browsers that offer an install prompt):** Settings → "Install the
  app" → **Install app** (the browser's own install prompt).
- **iPhone / iPad:** in Safari, Share → **Add to Home Screen**. Settings shows these steps.
- **Other browsers:** Settings points to the browser's own install menu where it has one.
- The card is hidden when the app already runs installed. Installed in either language, it is one
  app; the language switch works inside it.
- **Updates:** a new version installs in the background and waits. A banner offers **Reload** or
  **Later**; with Later, the update applies once every tab or window of the app is closed. The app
  never reloads on its own while you are editing.

### What works offline

| Situation                                                           | What you get                                                                                                                                                   |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App already open, connection drops                                  | A banner says you are offline. **Habits** and **Tasks** show what was last saved on this device ("Offline — … last updated …") with your queued changes on top |
| Habit check-in, skip or undo                                        | Kept on the device and sent when you reconnect                                                                                                                 |
| Task status change (complete, reopen, move between statuses)        | Kept on the device and sent when you reconnect                                                                                                                 |
| Quick capture                                                       | Kept on the device and sent when you reconnect                                                                                                                 |
| Creating or editing a task, and every other change                  | Needs a connection; the change fails as it would online                                                                                                        |
| Journal, mood and wellbeing, goals, planner, insights, AI coach     | Need a connection; nothing of them is stored on the device                                                                                                     |
| Opening the app (or a page) with no connection, from a cold start   | Only the **offline page** ("You're offline" + Try again), in your language. Pages are never stored on the device                                               |
| Opening the app while the network works but the server is down      | The page loads; Habits and Tasks fall back to the saved copy as above                                                                                          |

### How changes sync

- Changes waiting on the device appear as a counter in the header. Its popover explains them and
  has **Sync now**.
- They are sent **in the order you made them**, from one tab at a time, when the connection
  returns, when you come back to the app, every 30 seconds while something waits, after signing
  in, and on Sync now. When something was sent, the app reloads habits and tasks from the server.
- **Temporary problems** (no answer, server error, too many requests) are retried with growing
  pauses, up to 5 minutes apart; later changes wait behind them so nothing is applied out of order.
- **Session ended:** sending pauses and everything is kept; it resumes when you sign in again as
  the same person.
- **Refused by the server** (for example a habit that was deleted meanwhile): listed under
  "Couldn't sync" with **Retry** and **Discard**; later changes continue.
- **Limit:** at most **200** changes wait on one device. The next one is refused with "Too many
  changes are waiting to sync"; reconnect first.
- **Sent once:** each change carries an id, so a check-in or capture whose answer got lost is not
  applied twice when it is sent again (the server remembers ids for 7 days).

### When a change conflicts

- **Task status:** if the task was changed on another device or tab after you changed it here, your
  change is **not** applied and **not** thrown away. It appears under **"Changed elsewhere"** in the
  sync popover (and as a toast) with the task's title, your change and the status now:
  - **Keep server** drops your change;
  - **Apply mine** sends it again on top of the current version.
- **Habit check-ins:** the last check-in for a day wins (it is your latest intent).
- **Quick captures:** they only add items, so they cannot conflict.

### What is stored on this device

- **One offline database per account** (IndexedDB), holding only:
  - changes waiting to sync (habit check-ins, task status changes, quick-capture text);
  - **this week's habits** with their check-ins, without habit descriptions;
  - your **open tasks** (to do, in progress), without notes.
- **Never stored offline:** journal entries, mood and wellbeing, the capture inbox, AI
  conversations, goals, analytics, passwords or security tokens.
- **The app's files** (scripts, styles and the offline page) are cached by its service worker.
  They contain no personal data.
- The offline data is **not encrypted** on the device. Anyone who can open your browser profile can
  read it until it is deleted; that is why it is kept small.

**Deleting it:**

- **Sign out:** deletes the offline database of your account on this device, changes not yet sent
  included. Signing out this device from the sessions list and deleting the account do the same.
- **Settings → "Offline data" → Clear offline data:** empties it now. It first tells you how many
  unsent changes would be lost.
- **Signing in with another account** deletes other accounts' offline data on this device (where
  the browser can list its databases).
- If your **session just expires**, the waiting changes are kept and sent after you sign in again.
- Clearing the site's data in the browser settings removes everything, including the app's files.

### Notifications

Three channels, chosen per category in **Settings → Notifications** (in-app is on by default;
push and email are off until you turn them on). **Quiet hours** (in your profile time zone) hold
push and email until they end; in-app notifications always appear.

| Platform                                                  | In-app | Push                                                                                                 |
| --------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| Android — Chrome, Edge (Chromium browsers)                | Yes    | Yes, after **Enable push on this device** and allowing notifications; works while the app is closed  |
| Desktop — Chrome, Edge                                    | Yes    | Yes, the same way; the browser has to be running to receive                                          |
| iPhone / iPad (iOS / iPadOS 16.4 or later)                | Yes    | **Only in the app added to the Home Screen.** In a Safari tab the app explains how to add it        |
| Firefox (desktop, Android)                                | Yes    | Expected to work (Mozilla's push service is allowed); not covered by our automated tests            |
| Safari on macOS                                           | Yes    | Expected to work (Apple's push service is allowed); not covered by our automated tests              |
| Browsers without the Push API                             | Yes    | "This browser can't receive push notifications"                                                     |

- Push is set up **per device and per sign-in**: signing out stops push to that device, and the
  device list in Settings lets you remove any of them.
- **Notifications are blocked for this site** means the browser's permission was denied: allow it in
  the browser's site settings, then turn push on again.
- A device that fails 5 deliveries in a row is paused until you turn push on again there.
- Push and email show the habit, task or goal name on a lock screen or in a mailbox. Turn those
  channels on only for categories you are comfortable with.
- **Email** needs a verified address ("Verify email first") and a server with email set up; every
  email has a one-click unsubscribe for its category. At most 6 notification emails an hour are
  sent; the in-app copy is always kept.

### Reminders

- **Habits:** up to 3 times per habit (set in the habit dialog), on days the habit is due and only
  when nothing is recorded for that day yet. **Tasks:** the reminders set on open tasks. **Goals:**
  7 days and 1 day before the target date, at your reminder time. **Focus:** when a running focus
  block's time is up. **Inactivity:** an opt-in nudge after 2–14 days without a check-in, at most
  once a week.
- Times are in the **time zone of your profile** (Settings → Preferences), and handle daylight
  saving: a time that does not exist that day fires after the gap.
- They arrive **2–7 minutes after** the set time (the server checks every five minutes). After a
  server outage longer than 30 minutes, missed reminders are **skipped**, not sent late.

### Browser support

| Browser                                       | App and pages | Install                    | Offline queue and saved copy | Push                    | Tested automatically |
| --------------------------------------------- | ------------- | -------------------------- | ---------------------------- | ----------------------- | -------------------- |
| Chrome / Edge, desktop                        | Yes           | Yes (Install button)       | Yes                          | Yes                     | **Yes (Chromium)**   |
| Chrome / Edge, Android                        | Yes           | Yes (Install button)       | Yes                          | Yes                     | Chromium engine only |
| Safari, iPhone / iPad                         | Yes           | Share → Add to Home Screen | Expected                     | Home Screen app, 16.4+  | No                   |
| Safari, macOS                                 | Yes           | Browser menu, if offered   | Expected                     | Expected                | No                   |
| Firefox, desktop and Android                  | Yes           | Browser menu, if offered   | Expected                     | Expected                | No                   |

"Expected" means the app only uses standard APIs there (service worker, IndexedDB, Push API) but it
has not been verified. Without IndexedDB (some private modes) waiting changes live only as long as
the page stays open. Without Web Locks or `indexedDB.databases()` the app still works; two tabs
might then try to send at the same moment (the server applies each change once) and other
accounts' offline data is not cleaned up at sign-in.

### Known limitations

- **Cold start offline** shows only the offline page: pages themselves are never stored.
- **Small offline copy:** only this week's habits and the open tasks; nothing else can be read
  offline.
- **Few offline actions:** check-ins, task status changes and quick captures only. Creating or
  editing tasks offline is not possible yet.
- **200 waiting changes** per device at most.
- **Task status changes queued before the conflict check existed** are sent without a version and
  still overwrite (last write wins); everything queued now is checked.
- **A quick capture may be created twice** in a rare case: the server crashed after saving it and
  before recording the answer, and the app sent it again more than 2 minutes later.
- **Reminders ignore unsynced check-ins:** a habit checked in offline and not yet sent still gets its
  reminder.
- **Changing time zone** can repeat a reminder already sent that day once.
- **Reminder timing:** 2–7 minutes late, and skipped after an outage of more than 30 minutes.
  Flexible ("N times a week") habits are reminded on every tracked day until checked in, even when
  the week's target is met.
- **Time fields** (reminder times, quiet hours) use the browser's own time picker, so its digits and
  12/24-hour format follow the browser and device rather than the app language; in Persian they may
  show Latin digits.
- **Offline data is not encrypted** on the device (see above).
- **Email:** no email provider is set up yet, so notification emails are not delivered in
  production even when enabled.
- **Tested on Chromium only:** the service worker, offline queue and push are covered by automated
  tests in Chromium; other browsers are expected to work but are not verified.

## Part 2 — Operating it

All variables are also in the env table of [DEVELOPMENT_WORKFLOW](DEVELOPMENT_WORKFLOW.md) and in
`.env.example`. Secrets go in the deployment's secret store, never in the repository and never in a
`NEXT_PUBLIC_*` variable.

| Variable                                                 | Read by                | Purpose                                                                                                                                       |
| -------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_PWA_DISABLED`                               | web, **build time**    | `1` = kill switch: clients unregister the service worker and delete the `habit-…` caches on their next page load. Unset = enabled             |
| `HABIT_SW_VERSION`                                       | web, build time        | Service worker cache version; defaults to the commit (`GITHUB_SHA`, else `git rev-parse`, else `dev`). Each deploy installs a fresh worker    |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | api, worker          | Web Push. **All three or none**; none = push "Not available". The pair is checked at start-up; a mismatch stops the process                   |
| `EMAIL_NOTIFICATIONS_SECRET`                             | api, worker (same value) | Signs one-click unsubscribe links (≥ 32 characters, no whitespace). Unset = the email channel is "Not available"                            |
| `API_PUBLIC_URL`                                         | worker                 | The API's public origin, for the `List-Unsubscribe` header (https; http only on loopback; default `http://localhost:4000`)                    |
| `MAIL_TRANSPORT`                                         | worker                 | `log` (default) or `outbox`. Email notifications are delivered only by a transport that hands mail on — **not `log`**; no real provider yet   |
| `JOB_SCHEDULES_ENABLED`                                  | worker                 | Registers recurring jobs, among them `reminders.scan-5m`, `notifications.purge-daily` and `sync.idempotency-purge`                            |
| `PUSH_TEST_ENDPOINT_ORIGIN`                              | api, worker            | **Tests only**: one extra push-service origin (http allowed) for a local fake. Refused unless `NODE_ENV=test`                                |

**Generating keys.**

- VAPID: `pnpm --filter @habit/api build && pnpm --filter @habit/api push:vapid-keys` prints a new
  pair. Use one pair per environment and give the same values to the API and the worker.
- Email secret: for example `openssl rand -base64 48`.
- No key is committed; the test and browser suites generate ephemeral ones at start-up.

**Rotating — what breaks.**

- **VAPID pair:** existing subscriptions were made with the old public key; the push services
  refuse them (403 / 410) and the app deletes or eventually pauses them. Every user has to turn push
  on again on each device. The procedure is open (ROADMAP #61).
- **`EMAIL_NOTIFICATIONS_SECRET`:** every unsubscribe link already sent stops working
  (`INVALID_TOKEN`); the next email carries a fresh link. Users can always unsubscribe in Settings.
- **Deploying a new web build:** a new service worker installs, waits for the user (Reload / Later)
  and its caches start clean. Offline data in IndexedDB is kept across deploys (schema upgrades are
  append-only).

**Kill switches.**

- **Service worker / PWA:** rebuild and deploy the web app with `NEXT_PUBLIC_PWA_DISABLED=1`. The
  offline queue keeps working while a page is open, but nothing is served offline any more.
- **Push:** remove the three `VAPID_*` variables from the API and the worker and restart. Push
  shows "Not available"; queued push deliveries are recorded as skipped (`channel_unavailable`).
  Subscriptions stay stored and work again once the same pair is restored.
- **Email notifications:** remove `EMAIL_NOTIFICATIONS_SECRET` (or keep `MAIL_TRANSPORT=log`); the
  email channel becomes unavailable and deliveries are skipped.
- **Reminders and other scheduled jobs:** `JOB_SCHEDULES_ENABLED=false` on the worker stops
  registering every recurring job, not just reminders. Each user can also turn categories off.

**Reverse proxies** must not log query strings: the one-click unsubscribe URL carries its token in
the query (ADR-0072). Push endpoints are only accepted on known push services and are never logged
(ADR-0071).
