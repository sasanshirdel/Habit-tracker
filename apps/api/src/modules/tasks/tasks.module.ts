import { Module } from '@nestjs/common';
import { TaskPurgeHandler, TaskPurgeService } from './task-purge.js';
import { TaskService } from './task.service.js';
import { TaskTagsController, TasksController } from './tasks.controller.js';
import { TasksDataExportContributor } from './tasks-data-export.contributor.js';

/**
 * Tasks feature module (backlog P4-04, ADR-0040): the `tasks`, `task_checklist_items`,
 * `task_tags` and `task_tag_links` tables, their API under `/tasks` and `/task-tags` and the
 * `tasks` export section. Categories are the user's habit categories. Goal/habit links are P4-03,
 * views P4-06. P4-05 (ADR-0044): `task_recurrence_series`, the next occurrence on completion
 * (`task-recurrence.ts`), reminder definitions and `POST /tasks/recurrence-preview`.
 */
@Module({
  controllers: [TasksController, TaskTagsController],
  providers: [TaskService, TasksDataExportContributor],
  exports: [TaskService],
})
export class TasksModule {}

/** Worker-side part: the daily purge of deleted tasks (registered by `WorkerModule`). */
@Module({
  providers: [TaskPurgeService, TaskPurgeHandler],
  exports: [TaskPurgeHandler],
})
export class TasksJobsModule {}
