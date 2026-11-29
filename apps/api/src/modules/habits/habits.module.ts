import { Module } from '@nestjs/common';
import { HabitBatchService } from './habit-batch.service.js';
import { HabitCategoriesController } from './habit-categories.controller.js';
import { HabitCategoryService } from './habit-category.service.js';
import { HabitCheckInController } from './habit-check-in.controller.js';
import { HabitCheckInService } from './habit-check-in.service.js';
import { HabitDetailController } from './habit-detail.controller.js';
import { HabitDetailService } from './habit-detail.service.js';
import { HabitMetricsController } from './habit-metrics.controller.js';
import { HabitMetricsService } from './habit-metrics.service.js';
import { HabitPurgeHandler, HabitPurgeService } from './habit-purge.js';
import { HabitRepository } from './habit.repository.js';
import { HabitScheduleService } from './habit-schedule.service.js';
import { HabitService } from './habit.service.js';
import { HabitTemplatesController } from './habit-templates.controller.js';
import { HabitWeekService } from './habit-week.service.js';
import { HabitsController } from './habits.controller.js';
import { HabitsDataExportContributor } from './habits-data-export.contributor.js';

/**
 * Habits feature module (backlog P3-01, ADR-0028): owns the habit tables (categories, habits,
 * schedule versions, recorded occurrences, check-ins, notes, pauses) and their data-export
 * section. The schedule engine is P3-02 (pure library, `@habit/habit-engine`), versioning P3-03
 * (`HabitScheduleService`, ADR-0030), check-ins and statuses P3-04 (`HabitCheckInService`,
 * ADR-0031), the habits and categories API P3-06 (`HabitService`, `HabitCategoryService`,
 * ADR-0032), streaks and consistency P3-05 (`HabitMetricsService`, ADR-0034), the weekly matrix read P3-07
 * (`HabitWeekService`, ADR-0035), notes and activity of the habit detail page P3-09
 * (`HabitDetailService`, ADR-0037), the template library and batch add P3-10
 * (`HabitTemplatesController`, `HabitBatchService`, ADR-0038).
 */
@Module({
  controllers: [
    HabitsController,
    HabitCategoriesController,
    HabitCheckInController,
    HabitMetricsController,
    HabitDetailController,
    HabitTemplatesController,
  ],
  providers: [
    HabitRepository,
    HabitScheduleService,
    HabitCheckInService,
    HabitMetricsService,
    HabitService,
    HabitCategoryService,
    HabitWeekService,
    HabitDetailService,
    HabitBatchService,
    HabitsDataExportContributor,
  ],
  exports: [
    HabitRepository,
    HabitScheduleService,
    HabitCheckInService,
    HabitMetricsService,
    HabitService,
  ],
})
export class HabitsModule {}

/**
 * Worker-side part of the habits module: the daily purge of deleted habits (P3-06). Imported by
 * `WorkerModule`, which registers the handler in `JOB_HANDLERS` and `HABIT_SCHEDULES` in
 * `JOB_SCHEDULES`. No controllers.
 */
@Module({
  providers: [HabitPurgeService, HabitPurgeHandler],
  exports: [HabitPurgeHandler],
})
export class HabitsJobsModule {}
