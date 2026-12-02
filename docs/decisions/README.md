# Architecture Decision Records

Numbered, immutable-once-accepted records of significant decisions. To change a decision, add a
new ADR that supersedes the old one (and mark the old one `Superseded by ADR-NNNN`).

| #                                                             | Title                                                                                                                            | Status            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| [0001](0001-technology-stack-and-versions.md)                 | Technology stack and pinned versions                                                                                             | Accepted          |
| [0002](0002-monorepo-layout-and-tooling.md)                   | Monorepo layout and workspace tooling                                                                                            | Accepted          |
| [0003](0003-prd-relocation-and-agent-instructions.md)         | Relocate the PRD; concise AGENTS.md                                                                                              | Accepted          |
| [0004](0004-i18n-and-rtl.md)                                  | Internationalisation and RTL/LTR                                                                                                 | Accepted          |
| [0005](0005-auth-and-admin-identity-separation.md)            | Customer auth and separate admin identity                                                                                        | Accepted (design) |
| [0006](0006-modular-monolith-and-data-conventions.md)         | Modular monolith boundaries and data conventions                                                                                 | Accepted          |
| [0007](0007-testing-strategy.md)                              | Testing strategy and tools                                                                                                       | Accepted          |
| [0008](0008-branching-ci-and-review.md)                       | Branching, CI gates and review                                                                                                   | Accepted          |
| [0009](0009-api-conventions-validation-errors-pagination.md)  | API conventions: zod validation, errors, pagination, request ids                                                                 | Accepted          |
| [0010](0010-structured-logging-and-redaction.md)              | Structured logging and redaction                                                                                                 | Accepted          |
| [0011](0011-security-headers-cors-and-rate-limiting.md)       | Security headers, CORS and rate limiting                                                                                         | Accepted          |
| [0012](0012-openapi-from-zod.md)                              | OpenAPI generated from zod                                                                                                       | Accepted          |
| [0013](0013-design-system.md)                                 | Design system: shadcn/ui primitives on Radix, themes, fonts                                                                      | Accepted          |
| [0014](0014-frontend-data-layer.md)                           | Frontend data layer: fetch client, TanStack Query, error codes                                                                   | Accepted          |
| [0015](0015-browser-end-to-end-tests.md)                      | Browser end-to-end tests with Playwright                                                                                         | Accepted          |
| [0016](0016-architecture-boundary-check.md)                   | Architecture boundary check                                                                                                      | Accepted          |
| [0017](0017-identity-data-model.md)                           | Identity data model                                                                                                              | Accepted          |
| [0018](0018-email-password-authentication.md)                 | Email/password registration and sign-in                                                                                          | Accepted          |
| [0019](0019-csrf-and-deny-by-default-authentication.md)       | CSRF protection and deny-by-default authentication                                                                               | Accepted          |
| [0020](0020-web-authentication-pages-and-route-protection.md) | Web authentication pages and client-side route protection                                                                        | Accepted          |
| [0021](0021-email-verification-and-transactional-email.md)    | Email verification and the transactional email foundation                                                                        | Accepted          |
| [0022](0022-password-recovery.md)                             | Password recovery                                                                                                                | Accepted          |
| [0023](0023-session-management-and-security-events.md)        | Session management and customer security events                                                                                  | Accepted          |
| [0024](0024-profile-and-preferences.md)                       | Profile and preferences (avatar deferred)                                                                                        | Accepted          |
| [0025](0025-data-export-and-account-deletion.md)              | Data export and account deletion                                                                                                 | Accepted          |
| [0026](0026-recurring-jobs.md)                                | Recurring jobs (BullMQ job schedulers) and identity retention                                                                    | Accepted          |
| [0027](0027-form-server-errors-and-session-expiry.md)         | Server validation errors on form fields; session expiry (web)                                                                    | Accepted          |
| [0028](0028-habit-domain-model.md)                            | Habit domain model (habits, schedule versions, occurrences)                                                                      | Accepted          |
| [0029](0029-habit-schedule-engine.md)                         | Habit schedule engine (pure package, Solar Hijri months)                                                                         | Accepted          |
| [0030](0030-schedule-versioning.md)                           | Schedule versioning (effective dates, audited corrections)                                                                       | Accepted          |
| [0031](0031-occurrence-status-and-check-ins.md)               | Occurrence statuses and idempotent check-ins                                                                                     | Accepted          |
| [0032](0032-habits-api.md)                                    | Habits API (CRUD, archive/restore, soft delete, reorder, categories)                                                             | Accepted          |
| [0033](0033-landing-page.md)                                  | Public landing page (fonts, WebGL hero, scroll motion)                                                                           | Accepted          |
| [0034](0034-streaks-and-consistency-metrics.md)               | Streaks and consistency metrics (pure, bounded history)                                                                          | Accepted          |
| [0035](0035-weekly-habit-matrix.md)                           | Weekly habit matrix (batched week read, optimistic, keyboard grid)                                                               | Accepted          |
| [0036](0036-mobile-habit-experience.md)                       | Mobile habit experience (layout switch, swipe week strip, 44 px targets)                                                         | Accepted          |
| [0037](0037-habit-detail-page.md)                             | Habit detail page (composed reads, notes and activity API, accessible heatmap)                                                   | Accepted          |
| [0038](0038-habit-templates-and-onboarding.md)                | Habit templates and onboarding (static library, batch add, questionnaire)                                                        | Accepted          |
| [0039](0039-goals.md)                                         | Goals (model, CRUD, types, priority, status, archiving)                                                                          | Accepted          |
| [0040](0040-tasks.md)                                         | Tasks (model, subtasks, checklists, tags, API — backend)                                                                         | Accepted          |
| [0041](0041-goal-milestones-and-progress.md)                  | Goal milestones, measurable progress and append-only progress history                                                            | Accepted          |
| [0042](0042-goal-habit-task-links.md)                         | Goal ↔ habit ↔ task links: one goal per habit and top-level task, deleting rules                                                 | Accepted          |
| [0043](0043-task-views.md)                                    | Task views: list, calendar agenda, kanban by status with accessible drag-and-drop                                                | Accepted          |
| [0044](0044-task-recurrence-and-reminders.md)                 | Recurring tasks (RRULE subset, next occurrence on completion) and reminder definitions                                           | Accepted          |
| [0045](0045-planner.md)                                       | Daily / weekly planner: time blocks, available hours, flagged conflicts                                                          | Accepted          |
| [0046](0046-eisenhower-matrix.md)                             | Eisenhower matrix: explicit urgent / important flags on tasks, matrix view                                                       | Accepted          |
| [0047](0047-reviews.md)                                       | Daily and weekly reviews: planned versus actual, frozen at completion                                                            | Accepted          |
| [0048](0048-schedule-suggestions.md)                          | Smart schedule suggestions: deterministic proposal, confirmed before it is applied                                               | Accepted          |
| [0049](0049-focus-sessions.md)                                | Focus sessions and the Pomodoro timer: server timestamps, never a client counter                                                 | Accepted          |
| [0050](0050-focus-analytics.md)                               | Focus analytics: pure aggregation of settled blocks, split by local hour                                                         | Accepted          |
| [0051](0051-journal.md)                                       | Journal: private entries, tags, Persian-aware prefix search, calendar history                                                    | Accepted          |
| [0052](0052-quick-capture.md)                                 | Quick capture: a private inbox, converted to a task or a journal entry in one transaction                                        | Accepted          |
| [0053](0053-wellbeing.md)                                     | Wellbeing check-ins: explicit opt-in, separate tables, deletable on or off                                                       | Accepted          |
| [0054](0054-voice-dictation.md)                               | Voice-to-text dictation: browser speech recognition behind a provider seam, no audio kept                                        | Accepted          |
| [0055](0055-metrics-engine-and-analytics-snapshots.md)        | Deterministic metrics engine: pure metric registry, analytics snapshots, stale triggers                                          | Accepted          |
| [0056](0056-performance-dashboard.md)                         | Performance dashboard on `/overview`: registry metrics, plain accessible charts, no chart library                                | Accepted          |
| [0057](0057-insight-detection.md)                             | Insight detection: pure rule-based detectors, evidence and explicit confidence thresholds, computed on read                      | Accepted          |
| [0058](0058-recommendation-lifecycle.md)                      | Recommendation lifecycle: pure state machine, persisted snapshots and feedback, explicit sync with a cooldown                    | Accepted          |
| [0059](0059-improvement-experiments.md)                       | Improvement experiments: stored experiments, pure deterministic evaluation against the days before, an hourly job per local date | Accepted          |
| [0060](0060-generated-reviews.md)                             | Generated weekly and monthly reviews: rule-based payloads stored per closed period, an hourly job in each user's time zone       | Accepted          |
| [0061](0061-ai-provider-abstraction.md)                       | Server-only AI provider abstraction: `@habit/ai`, `fake` / `none` providers, retries and timeouts, versioned prompts             | Accepted          |

New ADRs: copy [`TEMPLATE.md`](TEMPLATE.md), use the next number, open it in the same PR as the change.
