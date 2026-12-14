import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './config/env.js';
import { DataExportModule } from './data-export/index.js';
import { DatabaseModule } from './database/index.js';
import { HealthModule } from './health/health.module.js';
import { AdminModule } from './modules/admin/index.js';
import { AiModule } from './modules/ai/index.js';
import { AnalyticsModule } from './modules/analytics/index.js';
import { BillingModule } from './modules/billing/index.js';
import { CapturesModule } from './modules/captures/index.js';
import { ContentModule } from './modules/content/index.js';
import { SupportModule } from './modules/support/index.js';
import { FocusModule } from './modules/focus/index.js';
import { NotificationsModule } from './modules/notifications/index.js';
import { JournalModule } from './modules/journal/index.js';
import { GoalsModule } from './modules/goals/index.js';
import { HabitsModule } from './modules/habits/index.js';
import { IdentityModule } from './modules/identity/index.js';
import { PlannerModule } from './modules/planner/index.js';
import { RecommendationsModule } from './modules/recommendations/index.js';
import { ReviewsModule } from './modules/reviews/index.js';
import { SyncModule } from './modules/sync/index.js';
import { SystemModule } from './modules/system/index.js';
import { TasksModule } from './modules/tasks/index.js';
import { WellbeingModule } from './modules/wellbeing/index.js';
import { QueueModule } from './queue/queue.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      // Local development: `.env` next to the API, else the repository-root `.env` created from
      // `.env.example`. Real environment variables always take precedence over files.
      envFilePath: ['.env', '../../.env'],
      validate: validateEnv,
    }),
    DatabaseModule,
    QueueModule,
    // Registers the global rate-limit guard. Keep it before modules that add authentication
    // guards (P2-03): global guards run in registration order, and the limiter must run first.
    RateLimitModule,
    // P10-12 (ADR-0091): module switches and maintenance mode. Its global availability guard runs
    // after the rate limiter and before authentication (the identity module's guard).
    SystemModule,
    HealthModule,
    // Global registry feature modules contribute their part of the user's data export to (P2-10).
    DataExportModule,
    IdentityModule,
    // P10-01 (ADR-0083): the separate administrative identity (admin sessions, `/api/v1/admin/*`).
    // Provides the admin authenticator the identity module's global AuthGuard calls on admin routes.
    AdminModule,
    HabitsModule,
    GoalsModule,
    TasksModule,
    PlannerModule,
    ReviewsModule,
    FocusModule,
    JournalModule,
    CapturesModule,
    WellbeingModule,
    AnalyticsModule,
    RecommendationsModule,
    AiModule,
    // P10-10 part 1 (ADR-0097): published help content under /help.
    ContentModule,
    // P10-11 part 1 (ADR-0098): customer support tickets under /support/tickets.
    SupportModule,
    // P8-03 (ADR-0069): idempotent replay of offline writes (global interceptor).
    SyncModule,
    // P8-04 (ADR-0070): in-app notifications and notification preferences.
    NotificationsModule,
    // P9-01 (ADR-0074): plans, plan versions, prices and entitlements (no payment provider).
    BillingModule,
  ],
})
export class AppModule {}
