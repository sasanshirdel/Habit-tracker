import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { listRecurrences, toRRule } from '@habit/habit-engine';
import {
  TASK_DELETED_RESTORE_DAYS,
  type RecurrencePreview,
  type Task,
  type TaskList,
  type TaskTag,
  type TaskTagList,
} from '@habit/shared-types';
import type {
  RecurrencePreviewRequest,
  TaskChecklistItemCreateRequest,
  TaskChecklistItemUpdateRequest,
  TaskChecklistOrderRequest,
  TaskCreateRequest,
  TaskExpectedVersionQuery,
  TaskListQuery,
  TaskTagRenameRequest,
  TaskUpdateRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { Idempotent } from '../../common/idempotency/idempotent.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { TaskService, TaskWriteError } from './task.service.js';
import { toTasksApiError } from './tasks-api.errors.js';
import {
  checklistItemCreateBodySchema,
  checklistItemIdParamSchema,
  checklistItemUpdateBodySchema,
  checklistOrderBodySchema,
  recurrencePreviewBodySchema,
  recurrencePreviewResponseSchema,
  tagIdParamSchema,
  tagRenameBodySchema,
  taskConflictErrorSchema,
  taskCreateBodySchema,
  taskExpectedVersionParamsSchema,
  taskIdParamSchema,
  taskListQueryParamsSchema,
  taskListSchema,
  taskNotFoundErrorSchema,
  taskSchema,
  taskTagListSchema,
  taskTagSchema,
  taskUpdateBodySchema,
} from './tasks.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s task or tag answers 404 exactly like a missing one.';
const EXPECTED_VERSION_NOTE =
  '`?expectedVersion=` (optional): the task `version` you last saw; refused with 409 ' +
  '`VERSION_CONFLICT` if it changed meanwhile, unless the request changes nothing.';

const notFound = {
  description: 'No such task (or item) of yours.',
  schema: taskNotFoundErrorSchema,
};
const conflict = { description: 'Conflict.', schema: taskConflictErrorSchema };
const invalid = {
  description: 'Malformed input or broken rules.',
  schema: validationFailedErrorSchema,
};
const one = (description: string) => ({ description, schema: taskSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toTasksApiError(error);
  }
}

const taskId = () => Param('taskId', new ZodValidationPipe(taskIdParamSchema));
const versionQuery = () => Query(new ZodValidationPipe(taskExpectedVersionParamsSchema));

/**
 * Tasks API (backlog P4-04, ADR-0040) under `/api/v1/tasks`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag(
  'Tasks',
  'Create, organise, complete, archive and delete your tasks, subtasks and checklists.',
)
@RequiresModule('tasks')
@Controller('tasks')
export class TasksController {
  constructor(private readonly tasks: TaskService) {}

  @ApiDoc({
    operationId: 'listTasks',
    summary: 'List your tasks',
    description:
      '`state`: `active` (default), `archived`, or `deleted` (deleted less than ' +
      `${TASK_DELETED_RESTORE_DAYS} days ago, still restorable). Filters: \`status\`, ` +
      '`priority`, `categoryId` (an id, or `none`), `tagId`, `parentId` (an id = its subtasks, ' +
      '`none` = top-level tasks only), `dueFrom` / `dueTo` (inclusive local dates; tasks without ' +
      'a due date are left out), `q` (title contains, case-insensitive). `sort`: `priority` ' +
      '(default; highest first, then soonest due), `due_date` (soonest first, none last) or ' +
      `\`created\` (newest first). ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'Your tasks.', schema: taskListSchema },
      400: { description: 'Malformed query.', schema: validationFailedErrorSchema },
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(taskListQueryParamsSchema)) query: TaskListQuery,
  ): Promise<TaskList> {
    return mapped(() => this.tasks.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createTask',
    summary: 'Create a task or subtask',
    description: `Creates a task (with tags and a checklist), or a subtask with \`parentId\`. ${PROTECTED_NOTE}`,
    responses: {
      201: one('The new task.'),
      400: invalid,
      404: {
        description: '`parentId` or `categoryId` is not one of yours.',
        schema: taskNotFoundErrorSchema,
      },
      409: {
        description: 'The parent is archived, or a cap is reached.',
        schema: taskConflictErrorSchema,
      },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post()
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(taskCreateBodySchema)) body: TaskCreateRequest,
  ): Promise<Task> {
    return mapped(() => this.tasks.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getTask',
    summary: 'Get a task',
    description: `One of your tasks (archived ones too), with tags, checklist and subtask counts. ${PROTECTED_NOTE}`,
    responses: { 200: one('The task.'), 404: notFound },
  })
  @Get(':taskId')
  get(@CurrentUser() user: RequestPrincipal, @taskId() id: string): Promise<Task> {
    return mapped(() => this.tasks.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'updateTask',
    summary: 'Edit a task, change its status or tags',
    description:
      'Archived tasks are read-only (409 `TASK_ARCHIVED`). With `expectedVersion`, a task that ' +
      'changed meanwhile answers 409 `VERSION_CONFLICT` with the current task in ' +
      '`details.current` (P8-03, ADR-0069). Replayable with an operation id (`X-Operation-Id`). ' +
      PROTECTED_NOTE,
    responses: { 200: one('The task after the edit.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Idempotent()
  @Patch(':taskId')
  async update(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @Body(new ZodValidationPipe(taskUpdateBodySchema)) body: TaskUpdateRequest,
  ): Promise<Task> {
    try {
      return await this.tasks.update(user.userId, id, body);
    } catch (error) {
      // P8-03 (ADR-0069): a stale client gets the server's task to show and resolve against.
      if (error instanceof TaskWriteError && error.code === 'VERSION_CONFLICT') {
        const current = await this.tasks.get(user.userId, id).catch(() => undefined);
        if (current) {
          throw toTasksApiError(
            new TaskWriteError(error.code, error.message, { ...error.details, current }),
          );
        }
      }
      throw toTasksApiError(error);
    }
  }

  @ApiDoc({
    operationId: 'deleteTask',
    summary: 'Delete a task',
    description:
      'Soft-deletes the task and its subtasks: they disappear everywhere (404) except the ' +
      '`deleted` list and your data export, can be brought back for ' +
      `${TASK_DELETED_RESTORE_DAYS} days with \`POST /tasks/{taskId}/undelete\`, and are then ` +
      `erased by a daily job. Deleting it again changes nothing. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':taskId')
  async delete(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @versionQuery() query: TaskExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.tasks.delete(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'archiveTask',
    summary: 'Archive a task',
    description:
      'Moves the task and its active subtasks out of the active list and makes them read-only; ' +
      `archiving an archived task changes nothing. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The archived task.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':taskId/archive')
  archive(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @versionQuery() query: TaskExpectedVersionQuery,
  ): Promise<Task> {
    return mapped(() => this.tasks.archive(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'restoreTask',
    summary: 'Restore an archived task',
    description:
      'Brings an archived task (and the subtasks archived with it) back to the active list; a ' +
      'no-op for an active task. A subtask of an archived task answers 409 `CONFLICT` ' +
      `\`parent_archived\`. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The restored task.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':taskId/restore')
  restore(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @versionQuery() query: TaskExpectedVersionQuery,
  ): Promise<Task> {
    return mapped(() => this.tasks.restore(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'undeleteTask',
    summary: 'Undelete a task',
    description:
      `Brings a task deleted less than ${TASK_DELETED_RESTORE_DAYS} days ago back as it was, ` +
      'with the subtasks deleted with it; a no-op for a task that is not deleted. A subtask of a ' +
      `deleted task answers 409 \`CONFLICT\` \`parent_deleted\`. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The task.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':taskId/undelete')
  undelete(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @versionQuery() query: TaskExpectedVersionQuery,
  ): Promise<Task> {
    return mapped(() => this.tasks.undelete(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'addTaskChecklistItem',
    summary: 'Add a checklist item',
    description: `Appends an item to the task’s checklist. ${PROTECTED_NOTE}`,
    responses: {
      201: one('The task with the new item.'),
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post(':taskId/checklist')
  addChecklistItem(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @Body(new ZodValidationPipe(checklistItemCreateBodySchema))
    body: TaskChecklistItemCreateRequest,
  ): Promise<Task> {
    return mapped(() => this.tasks.addChecklistItem(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'reorderTaskChecklist',
    summary: 'Reorder the checklist',
    description: `Puts the checklist in the given order. ${PROTECTED_NOTE}`,
    responses: { 200: one('The task.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Put(':taskId/checklist/order')
  reorderChecklist(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @Body(new ZodValidationPipe(checklistOrderBodySchema)) body: TaskChecklistOrderRequest,
  ): Promise<Task> {
    return mapped(() => this.tasks.reorderChecklist(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'updateTaskChecklistItem',
    summary: 'Edit or tick a checklist item',
    description: `Changes an item’s title and/or done flag. ${PROTECTED_NOTE}`,
    responses: { 200: one('The task.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Patch(':taskId/checklist/:itemId')
  updateChecklistItem(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @Param('itemId', new ZodValidationPipe(checklistItemIdParamSchema)) itemId: string,
    @Body(new ZodValidationPipe(checklistItemUpdateBodySchema))
    body: TaskChecklistItemUpdateRequest,
  ): Promise<Task> {
    return mapped(() => this.tasks.updateChecklistItem(user.userId, id, itemId, body));
  }

  @ApiDoc({
    operationId: 'deleteTaskChecklistItem',
    summary: 'Remove a checklist item',
    description: `Removes the item for good. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The task without the item.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Delete(':taskId/checklist/:itemId')
  deleteChecklistItem(
    @CurrentUser() user: RequestPrincipal,
    @taskId() id: string,
    @Param('itemId', new ZodValidationPipe(checklistItemIdParamSchema)) itemId: string,
    @versionQuery() query: TaskExpectedVersionQuery,
  ): Promise<Task> {
    return mapped(() =>
      this.tasks.deleteChecklistItem(user.userId, id, itemId, query.expectedVersion),
    );
  }

  @ApiDoc({
    operationId: 'previewTaskRecurrence',
    summary: 'Preview a recurrence rule',
    description:
      'The next occurrences (local dates) of a rule anchored on `anchorDate` — what a repeating ' +
      'task with that rule and due date would produce. Pure: nothing is stored. ' +
      PROTECTED_NOTE,
    responses: {
      200: { description: 'The occurrences.', schema: recurrencePreviewResponseSchema },
      400: invalid,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('recurrence-preview')
  preview(
    @Body(new ZodValidationPipe(recurrencePreviewBodySchema)) body: RecurrencePreviewRequest,
  ): RecurrencePreview {
    const options =
      body.after === undefined ? { limit: body.count } : { limit: body.count, after: body.after };
    return {
      dates: listRecurrences(body.rule, body.anchorDate, options).map((o) => o.date),
      rrule: toRRule(body.rule),
    };
  }
}

/** Task tags API (backlog P4-04, ADR-0040) under `/api/v1/task-tags`. Tags are created by naming them on a task. */
@ApiTag('Task tags', 'List, rename and delete the tags of your tasks.')
@RequiresModule('tasks')
@Controller('task-tags')
export class TaskTagsController {
  constructor(private readonly tasks: TaskService) {}

  @ApiDoc({
    operationId: 'listTaskTags',
    summary: 'List your tags',
    description: `Every tag of yours, by name, with how many non-deleted tasks carry it. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'Your tags.', schema: taskTagListSchema } },
  })
  @Get()
  list(@CurrentUser() user: RequestPrincipal): Promise<TaskTagList> {
    return mapped(() => this.tasks.listTags(user.userId));
  }

  @ApiDoc({
    operationId: 'renameTaskTag',
    summary: 'Rename a tag',
    description: `Renames the tag on every task carrying it; a name another tag of yours has (case-insensitive) answers 409 \`TAG_NAME_TAKEN\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The tag.', schema: taskTagSchema },
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @Patch(':tagId')
  rename(
    @CurrentUser() user: RequestPrincipal,
    @Param('tagId', new ZodValidationPipe(tagIdParamSchema)) tagId: string,
    @Body(new ZodValidationPipe(tagRenameBodySchema)) body: TaskTagRenameRequest,
  ): Promise<TaskTag> {
    return mapped(() => this.tasks.renameTag(user.userId, tagId, body));
  }

  @ApiDoc({
    operationId: 'deleteTaskTag',
    summary: 'Delete a tag',
    description: `Deletes the tag and removes it from every task (their versions do not change). ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':tagId')
  async delete(
    @CurrentUser() user: RequestPrincipal,
    @Param('tagId', new ZodValidationPipe(tagIdParamSchema)) tagId: string,
  ): Promise<void> {
    await mapped(() => this.tasks.deleteTag(user.userId, tagId));
  }
}
