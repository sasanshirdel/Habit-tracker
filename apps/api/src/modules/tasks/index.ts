/**
 * Public surface of the tasks feature module (ADR-0006: other code imports only this file).
 *
 * P4-04 (ADR-0040): tasks with one level of subtasks, ordered checklists, tags, priority, dates,
 * durations and notes; `TaskService` and routes under `/tasks` and `/task-tags`, the daily purge
 * of deleted tasks (`TasksJobsModule`, `TASK_SCHEDULES`) and the `tasks` export section.
 */
export {
  TaskNotFoundError,
  TaskService,
  TaskWriteError,
  TASK_DELETED_RESTORE_MS,
  type TaskConflictReason,
  type TaskWriteErrorCode,
} from './task.service.js';
export { applyTaskStatus, toTask } from './task-mappers.js';
export { TasksDataExportContributor } from './tasks-data-export.contributor.js';
export { TasksJobsModule, TasksModule } from './tasks.module.js';
export {
  TASK_PURGE_JOB,
  TASK_PURGE_SCHEDULE,
  TASK_SCHEDULES,
  TaskPurgeHandler,
  TaskPurgeService,
} from './task-purge.js';
