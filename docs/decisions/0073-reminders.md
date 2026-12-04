# ADR-0073: Reminders — a five-minute scan with deterministic dedupe keys

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P8-07 (#75). Builds on P8-04 (notification infrastructure, ADR-0070), P8-05 (Web
  Push, ADR-0071), P8-06 (email, ADR-0072), P3-06 (habits), P4-05 (task reminder definitions,
  ADR-0044), P4-01 (goals) and P5-01 (focus sessions).
- **Owner questions:** ROADMAP decision #63 (all choices below are interim and reversible).

## Context

ADR-0070 gave one producer entry point, `NotificationService.notify()`, with the category × channel
preferences, per-user dedupe keys, quiet hours (profile time zone) and channel delivery. The
categories `habits`, `tasks`, `goals`, `focus` and `inactivity` existed with no producer. Tasks have
stored reminder definitions since P4-05 (`before_due` _n_ days at a local time, `on_date` at a local
date and time; "delivered from Phase 8"). Habits have no reminder field. #75 asks for reminder
producers per domain that respect preferences and "fire at the right local time across DST", with
time-based unit tests.

## Decision

1. **One scan job, five producers.** A new `reminders` module (worker side only, no routes, no
   tables) runs `reminders.scan` from the schedule `reminders.scan-5m`, cron `2-57/5 * * * *` (UTC):
   every five minutes on minutes no other job uses (analytics :00/:15/:30/:45, notification purge
   01:05, experiments :20, idempotency purge :25, reviews :40, the daily purges 23:30–23:55,
   materialisation 00:10). A reminder set for 09:00 arrives by 09:02–09:07 local. Every five
   minutes, not every minute: each run is a handful of indexed queries, but five minutes is
   precise enough for reminders and keeps the queue quiet. The job has no payload, 2 attempts.
2. **Window and catch-up.** A reminder fires when its instant lies in `(now − 30 min, now]`
   (`REMINDER_SCAN_POLICY.graceMinutes`). Overlapping runs, a retry or a restart see the same
   instant again; the dedupe key makes the first `notify()` win (`duplicate` afterwards). After
   downtime longer than 30 minutes the missed reminders are **skipped**, not sent late (a
   reminder hours late is noise). BullMQ runs one missed scheduled run when the worker comes back,
   which falls in this rule.
3. **Local time, DST-safe.** Instants come from the pure `@habit/habit-engine` functions
   (`dailyReminderSlots`, `goalReminderSlots`, `reminderInstant`, all on `zonedInstant` from
   ADR-0044): a local date + `HH:MM` in the user's profile time zone (`user_preferences.timezone`;
   UTC when missing or unknown). A wall time skipped by DST fires after the gap (02:30 on a
   spring-forward day → 03:30); a repeated one fires at its first occurrence; the date + time in
   the dedupe key keeps it to one send. Only today's and yesterday's local dates can be in the
   window.
4. **Deterministic dedupe keys** (`reminderDedupeKey`, ≤ 200 characters): `habit:{id}:{date}:{HH:MM}`,
   `task:{id}:{fireDate}:{HH:MM}` (so a moved due date reminds again), `goal:{id}:{targetDate}:{7|1}d`
   (a moved deadline reminds again), `focus:{sessionId}:end`, `inactivity:{localDate}`.
5. **Producers and skip rules.**
   - **Habits** — up to **3** reminder times per habit (new `habits.reminder_minutes smallint[]`,
     minutes after local midnight, distinct, ascending; CHECK), set in the habit dialog. Sent on
     days the engine marks `due` or `flexible` (not `off`, `paused`, `inactive`) and only when
     nothing is recorded for that day (any `habit_occurrences` row — a value or a skip — counts as
     checked in). Archived and deleted habits are never read. Category `habits`, link
     `/habits/{id}`, kept 2 days.
   - **Tasks** — the stored P4-05 definitions of **open** tasks (`todo`, `in_progress`; not
     archived or deleted); completed and cancelled tasks are skipped. Category `tasks`, link
     `/tasks`, kept 7 days. The task dialog already had the editor (P4-05); its hint now says the
     reminders are sent.
   - **Goals** — the target date **7 days and 1 day before**, at the user's reminder time, while
     the goal is not `completed` or `abandoned`, not archived or deleted. Category `goals`, link
     `/goals/{id}`, kept 7 days. Milestone dates are not reminded (follow-up).
   - **Focus** — #75 names no focus reminder, so it is minimal: a running, not paused, `focus`
     segment whose planned time is up (`started_at + paused_ms + planned_minutes`) gets one "time is
     up" notification — useful as a push when the tab is closed. Breaks are not reminded; no
     planned-block reminders (the planner is not a calendar yet). Category `focus`, link `/focus`.
   - **Inactivity** — **opt-in** (off by default), after _N_ days (2–14, default 3) without a
     check-in (no `habit_occurrences` row written in that time), only for users with an active
     habit created at least _N_ days ago, at the user's reminder time, **at most once per 7 days**
     (no `inactivity.nudge` notification in the last 7 days). Gentle wording. Category
     `inactivity`, link `/habits`, kept 14 days.
6. **Preferences are `notify()`'s.** Each reminder kind maps to its existing category, so the
   category × channel matrix (in-app on by default, push and email opt-in), quiet hours (push and
   email deferred, in-app never held), the email rules and unsubscribe all apply unchanged. No
   new category.
7. **Settings.** `notification_settings` gains `reminder_minute` (default 09:00; the time of goal
   and inactivity reminders), `inactivity_enabled` (default false) and `inactivity_days` (default
   3, CHECK 2–14). `GET`/`PUT /notification-preferences` carry them as `reminders` (`time`, `inactivity`,
   `inactivityDays`) (validated by `notificationReminderSettingsSchema`); Settings →
   Notifications has a Reminders section. Habits and tasks keep their own times.
8. **Efficient reads.** Each producer reads only rows that can fire: partial indexes
   `habits_reminder_scan_idx` (has reminders, active), `tasks_reminder_scan_idx` (has reminders,
   open, active), `notification_settings_inactivity_idx` (opted in) — SQL only, Prisma cannot
   declare partial indexes (migrate diff stays clean) — and `goals_target_date_idx`. Habits are
   pre-filtered in SQL by local minute of day (100 minutes of slack for the grace window, the
   cadence and a DST hour), tasks by a due-date / `on_date` window, goals by target date, focus by
   the planned-end window. Keyset batches of 500. Exact checks then run in the engine.
9. **Messages.** Message keys `habitReminder`, `taskReminder`, `goalDueWeek`, `goalDueTomorrow`,
   `focusEnded`, `inactivityNudge` (title + body) in `notifications.templates` (fa/en) and the
   server-side push/email table (`PUSH_TEMPLATES`, parity test). Parameters: the habit, task or
   goal name (already validated ≤ 200 characters) — the same names the user sees in the app — and,
   for the nudge, the number of days (stored, not shown: the texts avoid digits so the push/email
   table and the in-app text stay identical and Persian digits are never wrong). Logs carry counts only, never names or ids.
10. **Data.** Migration `20261225090000_reminders` is additive (columns with defaults, indexes, no
    data change). No new table; `reminder_minutes` is in the habit (export section `habits`,
    `reminderTimes`), the reminder settings in the export section `notifications` (`reminders`);
    the reminder notifications are ordinary notifications (already exported, purged and cascaded).

## Consequences

- Reminders arrive up to ~7 minutes after their time; never twice for the same key; never more
  than 30 minutes late.
- A user who changes time zone gets reminders at the new local time from the next scan; a reminder
  already sent today under the old zone may repeat once when the local date + time differs.
- A habit reminder is decided on the server: a check-in made offline and not yet synced does not
  stop it.
- Flexible ("N times a week") habits are reminded on every tracked day until checked in, even when
  the week's target is already met (follow-up: skip when the period target is met).
- Name parameters in a push or email are visible on a lock screen or in a mailbox; the user chose
  those channels per category (in-app only by default).

## Alternatives considered

- **One delayed job per reminder** (enqueue at the instant): exact timing, but every edit, check-in,
  completion, time-zone change and deletion must cancel or move jobs; Redis loss loses reminders.
  The scan recomputes from the database each run.
- **Every minute:** more precise, five times the queries; five minutes is enough for reminders.
- **Sending late after downtime:** rejected; a missed 07:30 reminder at 11:00 is noise.
- **A `reminders` table** with per-reminder rows: not needed while habits have ≤ 3 times and tasks
  keep their JSON definitions.
