# @habit/worker

Background worker process (backlog P1-03). Runs the BullMQ consumers for the API's queues as a
separate process built from the same codebase (ARCHITECTURE §1, ADR-0006):

- the worker module, job handlers and queue definitions live in `apps/api` (`src/worker/`,
  `src/queue/`) and are imported through the API's package exports `@habit/api/worker` and
  `@habit/api/queue` (built `dist/`, ADR-0002 addendum);
- this app owns only the process lifecycle (`src/main.ts`, `src/lifecycle.ts`): boot a Nest
  application context (no HTTP server), and on `SIGTERM`/`SIGINT` drain in-flight jobs (bounded by
  `WORKER_SHUTDOWN_TIMEOUT_MS`), close connections and exit `0`; a second signal exits `1`
  immediately. Jobs cut off by a timeout or crash are recovered by BullMQ as stalled and retried.

Configuration: `NODE_ENV`, `DATABASE_URL`, `REDIS_URL`, `QUEUE_PREFIX`, `WORKER_CONCURRENCY`,
`WORKER_SHUTDOWN_TIMEOUT_MS`, `JOB_SCHEDULES_ENABLED`, `MAIL_TRANSPORT`, `MAIL_OUTBOX_DIR`, `MAIL_FROM`, `WEB_APP_URL`,
`LOG_LEVEL`, `LOG_FORMAT` (see `.env.example` and docs/DEVELOPMENT_WORKFLOW.md).

Queues consumed: `system` and, since P2-04, `email` (verification and "already registered"
emails, ADR-0021; password-reset links and "password changed" notices since P2-05, ADR-0022). Emails are only logged (`MAIL_TRANSPORT=log`, default) or written as JSON files
to a local directory (`MAIL_TRANSPORT=outbox` + `MAIL_OUTBOX_DIR`) — open the link from the file to
verify an account locally. No real email provider is configured yet. Invalid
configuration stops the process with exit code 1, naming the variable but never its value.

Logs are structured JSON lines on stdout (P1-07, ADR-0010), the same format as the API; lines
logged while a job runs carry `jobId`, `jobName` and `attempt` (never the payload).

Jobs it runs for the identity module: verification / password-reset / password-changed / account
deleted emails, `identity.account-purge` (P2-10, ADR-0025), which erases accounts whose 30-day
restore window has passed, and `identity.retention-cleanup` (ADR-0023/0026), which deletes old
security events, long-ended sessions and expired emailed links for every account.

Recurring jobs (ADR-0026): at start-up, in the background, the worker registers the declared
schedules as BullMQ job schedulers in Redis (cron in UTC) and re-checks them hourly; every replica
does this, and each run is still a single job. Today: `identity.account-purge-daily` at 23:30 UTC
and `identity.retention-cleanup-daily` at 23:45 UTC (03:00 / 03:15 Tehran), the daily purges of
deleted habits, goals and tasks, and (P6-01, ADR-0055) `analytics.materialise-daily` at 00:10 UTC
(metric snapshots of the last 8 closed local days of every user) and
`analytics.recompute-stale-15m` every 15 minutes (snapshots marked stale by corrections), and (P6-05, ADR-0059)
`experiments.advance-hourly` at minute 20 of every hour (starts and evaluates experiments on each user's local date), and (P6-06, ADR-0060)
`reviews.generate-hourly` at minute 40 of every hour (stores the generated weekly and monthly reviews of periods that closed in each user's time zone), and (P8-03, ADR-0069)
`sync.idempotency-purge-hourly` at minute 25 of every hour (deletes expired idempotency records), and (P8-04, ADR-0070)
`notifications.purge-daily` at 01:05 UTC (deletes expired notifications and those read or dismissed 30+ days ago), and (P8-07, ADR-0073)
`reminders.scan-5m` every five minutes at minutes 2, 7, … 57 (sends habit, task, goal, focus and inactivity reminders due in the last 30 minutes, in each user's time zone), and (P10-13, ADR-0099)
`system.security-signals-purge-daily` at 23:50 UTC (deletes security signal rows older than 90 days), and the billing jobs `billing.lifecycle-scan-hourly` (minute 13), `billing.payments-reconcile-hourly` (minute 33) and (P9-10 part 2, ADR-0103) `billing.refunds-reconcile-15m` at minutes 8, 23, 38 and 53 (looks up refunds stuck in requested / pending for 30+ minutes at the provider and settles them through the webhook path; one run at a time by advisory lock; never re-sends a refund); the worker also consumes `notifications.deliver` (one queued channel delivery; nothing is queued until push or email is available). A run missed while no
worker was up executes once when one is back. `JOB_SCHEDULES_ENABLED=false` skips registration
(integration tests; a deployment that triggers the jobs itself). To run one now, enqueue the job
(empty payload) — all are idempotent.

The worker has no health endpoint yet; liveness is the process itself. Job/queue monitoring arrives
with system management (P10-12) and observability (P12-05).

```bash
pnpm build:deps                                 # packages + API library (dist/)
pnpm --filter @habit/worker dev                 # build, then run with --watch on dist/
pnpm --filter @habit/worker build && pnpm --filter @habit/worker start
pnpm --filter @habit/worker test                # unit tests (lifecycle)
pnpm --filter @habit/worker test:integration    # real process vs real Redis (DATABASE_URL, REDIS_URL)
```
