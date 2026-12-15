import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateWorkerEnv } from '../config/env.js';
import { DatabaseModule } from '../database/index.js';
import {
  AccountDeletedEmailHandler,
  AccountPurgeHandler,
  IDENTITY_SCHEDULES,
  IdentityJobsModule,
  IdentityRetentionHandler,
  PasswordChangedEmailHandler,
  PasswordResetEmailHandler,
  VerificationEmailHandler,
} from '../modules/identity/index.js';
import {
  ANALYTICS_SCHEDULES,
  AnalyticsJobsModule,
  AnalyticsMaterialiseHandler,
  AnalyticsRecomputeHandler,
} from '../modules/analytics/index.js';
import {
  EXPERIMENT_SCHEDULES,
  ExperimentsAdvanceHandler,
  RecommendationsJobsModule,
} from '../modules/recommendations/index.js';
import {
  REVIEW_SCHEDULES,
  ReviewsGenerateHandler,
  ReviewsJobsModule,
} from '../modules/reviews/index.js';
import { GOAL_SCHEDULES, GoalPurgeHandler, GoalsJobsModule } from '../modules/goals/index.js';
import { HABIT_SCHEDULES, HabitPurgeHandler, HabitsJobsModule } from '../modules/habits/index.js';
import { TASK_SCHEDULES, TaskPurgeHandler, TasksJobsModule } from '../modules/tasks/index.js';
import { IdempotencyPurgeHandler, SYNC_SCHEDULES, SyncJobsModule } from '../modules/sync/index.js';
import {
  NOTIFICATION_SCHEDULES,
  NotificationDeliverHandler,
  NotificationPurgeHandler,
  NotificationsJobsModule,
} from '../modules/notifications/index.js';
import {
  REMINDER_SCHEDULES,
  RemindersJobsModule,
  RemindersScanHandler,
} from '../modules/reminders/index.js';
import {
  BILLING_SCHEDULES,
  BillingJobsModule,
  LifecycleScanHandler,
  PaymentsReconcileHandler,
  RefundsReconcileHandler,
} from '../modules/billing/index.js';
import {
  SYSTEM_SCHEDULES,
  SecuritySignalsPurgeHandler,
  SystemJobsModule,
} from '../modules/system/index.js';
import { QueueModule } from '../queue/queue.module.js';
import { JOB_HANDLERS, type JobHandler } from './job-handler.js';
import { JOB_SCHEDULES, JobScheduleRegistrar } from './job-schedules.service.js';
import { SystemNoopJobHandler } from './system-noop.handler.js';
import { WorkerHost } from './worker-host.service.js';

/**
 * Root module of the worker process (`apps/worker`, backlog P1-03). Reuses the API's platform
 * modules (config, database, queue) — same codebase, separate process (ARCHITECTURE §1). Feature
 * modules add their handlers to `JOB_HANDLERS` and their recurring jobs to `JOB_SCHEDULES`
 * (registered in Redis by `JobScheduleRegistrar`, ADR-0026) as they are built.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env', '../../.env'],
      validate: validateWorkerEnv,
    }),
    DatabaseModule,
    QueueModule,
    // Feature modules' job handlers (P2-04 verification/registration, P2-05 password emails,
    // P2-10 account-deleted email and account purge, ADR-0026 retention clean-up).
    IdentityJobsModule,
    // P3-06: daily purge of deleted habits.
    HabitsJobsModule,
    // P4-01: daily purge of deleted goals.
    GoalsJobsModule,
    // P4-04: daily purge of deleted tasks.
    TasksJobsModule,
    // P6-01: nightly analytics materialisation and the stale sweep.
    AnalyticsJobsModule,
    // P6-05: hourly start / evaluation of experiments.
    RecommendationsJobsModule,
    // P6-06: hourly generation of weekly and monthly reviews.
    ReviewsJobsModule,
    // P8-03: hourly purge of expired idempotency records.
    SyncJobsModule,
    // P8-04: notification deliveries and the daily notification purge.
    NotificationsJobsModule,
    // P8-07: the five-minute reminder scan.
    RemindersJobsModule,
    // P9-03: the hourly subscription lifecycle scan (+ P9-07 payments reconciliation, P9-10
    // part 2 stuck-refund sweep).
    BillingJobsModule,
    // P10-13 (ADR-0099): the daily security signal retention purge.
    SystemJobsModule,
  ],
  providers: [
    SystemNoopJobHandler,
    {
      provide: JOB_HANDLERS,
      useFactory: (
        noop: SystemNoopJobHandler,
        verificationEmail: VerificationEmailHandler,
        passwordResetEmail: PasswordResetEmailHandler,
        passwordChangedEmail: PasswordChangedEmailHandler,
        accountDeletedEmail: AccountDeletedEmailHandler,
        accountPurge: AccountPurgeHandler,
        identityRetention: IdentityRetentionHandler,
        habitPurge: HabitPurgeHandler,
        goalPurge: GoalPurgeHandler,
        taskPurge: TaskPurgeHandler,
        analyticsMaterialise: AnalyticsMaterialiseHandler,
        analyticsRecompute: AnalyticsRecomputeHandler,
        experimentsAdvance: ExperimentsAdvanceHandler,
        reviewsGenerate: ReviewsGenerateHandler,
        idempotencyPurge: IdempotencyPurgeHandler,
        notificationPurge: NotificationPurgeHandler,
        notificationDeliver: NotificationDeliverHandler,
        remindersScan: RemindersScanHandler,
        lifecycleScan: LifecycleScanHandler,
        paymentsReconcile: PaymentsReconcileHandler,
        refundsReconcile: RefundsReconcileHandler,
        securitySignalsPurge: SecuritySignalsPurgeHandler,
      ): JobHandler[] => [
        noop,
        verificationEmail,
        passwordResetEmail,
        passwordChangedEmail,
        accountDeletedEmail,
        accountPurge,
        identityRetention,
        habitPurge,
        goalPurge,
        taskPurge,
        analyticsMaterialise,
        analyticsRecompute,
        experimentsAdvance,
        reviewsGenerate,
        idempotencyPurge,
        notificationPurge,
        notificationDeliver,
        remindersScan,
        lifecycleScan,
        paymentsReconcile,
        refundsReconcile,
        securitySignalsPurge,
      ],
      inject: [
        SystemNoopJobHandler,
        VerificationEmailHandler,
        PasswordResetEmailHandler,
        PasswordChangedEmailHandler,
        AccountDeletedEmailHandler,
        AccountPurgeHandler,
        IdentityRetentionHandler,
        HabitPurgeHandler,
        GoalPurgeHandler,
        TaskPurgeHandler,
        AnalyticsMaterialiseHandler,
        AnalyticsRecomputeHandler,
        ExperimentsAdvanceHandler,
        ReviewsGenerateHandler,
        IdempotencyPurgeHandler,
        NotificationPurgeHandler,
        NotificationDeliverHandler,
        RemindersScanHandler,
        LifecycleScanHandler,
        PaymentsReconcileHandler,
        RefundsReconcileHandler,
        SecuritySignalsPurgeHandler,
      ],
    },
    // Recurring jobs (ADR-0026): feature modules declare them next to their jobs.
    {
      provide: JOB_SCHEDULES,
      useValue: [
        ...IDENTITY_SCHEDULES,
        ...HABIT_SCHEDULES,
        ...GOAL_SCHEDULES,
        ...TASK_SCHEDULES,
        ...ANALYTICS_SCHEDULES,
        ...EXPERIMENT_SCHEDULES,
        ...REVIEW_SCHEDULES,
        ...SYNC_SCHEDULES,
        ...NOTIFICATION_SCHEDULES,
        ...REMINDER_SCHEDULES,
        ...BILLING_SCHEDULES,
        ...SYSTEM_SCHEDULES,
      ],
    },
    JobScheduleRegistrar,
    WorkerHost,
  ],
  exports: [WorkerHost, JobScheduleRegistrar],
})
export class WorkerModule {}
