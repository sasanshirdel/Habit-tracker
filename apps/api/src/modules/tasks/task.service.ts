import { Injectable } from '@nestjs/common';
import {
  TASK_CHECKLIST_MAX,
  TASK_DELETED_RESTORE_DAYS,
  TASK_LIST_MAX,
  TASK_SUBTASKS_MAX,
  TASK_TAGS_PER_USER_MAX,
  type Task,
  type TaskList,
  type TaskTag,
  type TaskTagList,
  type TaskQuadrantFilter,
} from '@habit/shared-types';
import {
  SUBTASK_GOAL_MESSAGE,
  SUBTASK_RECURRENCE_MESSAGE,
  taskRuleIssues,
  taskTagKey,
  type TaskChecklistItemCreateRequest,
  type TaskChecklistItemUpdateRequest,
  type TaskChecklistOrderRequest,
  type TaskCreateRequest,
  type TaskListQuery,
  type TaskTagRenameRequest,
  type TaskUpdateRequest,
  taskQuadrantFlags,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma, type Task as TaskRow } from '../../generated/prisma/client.js';
import { assertLinkableGoal, toDbDate } from '../habits/index.js';
import { createSeries, handOver, sameRule, stopSeries } from './task-recurrence.js';
import {
  NO_SUBTASKS,
  TASK_INCLUDE,
  applyTaskStatus,
  subtaskCountsByParent,
  toTask,
  type TaskRowWithRelations,
} from './task-mappers.js';

/** No task of this user with this id (missing, deleted, or someone else's — indistinguishable). */
export class TaskNotFoundError extends Error {
  override readonly name = 'TaskNotFoundError';
  constructor(readonly what: 'task' | 'parent' | 'category' | 'checklist_item' | 'tag' = 'task') {
    super(`${what} not found`);
  }
}

/** Why a task write was refused; the HTTP layer maps each to an error code. */
export type TaskWriteErrorCode =
  /** `expectedVersion` is not the stored version (and the write would change something). */
  | 'VERSION_CONFLICT'
  /** The task (or the parent of a new subtask) is archived: restore it first. */
  | 'TASK_ARCHIVED'
  /** Input only the stored task can reject (field-level, `details.issues`). */
  | 'INVALID_INPUT'
  /** A cap or a parent state (`details.reason`). */
  | 'CONFLICT'
  /** A checklist order that does not list exactly the current items. */
  | 'ORDER_MISMATCH'
  /** Another tag of the user already has this name (case-insensitive). */
  | 'TAG_NAME_TAKEN';

/** `details.reason` of a `CONFLICT`. */
export type TaskConflictReason =
  'subtask_limit' | 'checklist_limit' | 'tag_limit' | 'parent_archived' | 'parent_deleted';

export class TaskWriteError extends Error {
  override readonly name = 'TaskWriteError';
  constructor(
    readonly code: TaskWriteErrorCode,
    message: string,
    /** Safe, structured details (versions, field paths, reasons — never user text). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = 'P2003';
const UNIQUE_VIOLATION = 'P2002';
const DAY_MS = 86_400_000;
export const TASK_DELETED_RESTORE_MS = TASK_DELETED_RESTORE_DAYS * DAY_MS;

const versionConflict = (currentVersion: number) =>
  new TaskWriteError('VERSION_CONFLICT', 'The task changed since it was read', { currentVersion });
const archived = () =>
  new TaskWriteError('TASK_ARCHIVED', 'The task is archived; restore it first');
const conflict = (reason: TaskConflictReason, message: string, limit?: number) =>
  new TaskWriteError('CONFLICT', message, limit === undefined ? { reason } : { reason, limit });
const invalidInput = (field: string, message: string) =>
  new TaskWriteError('INVALID_INPUT', message, {
    issues: [{ field: `body.${field}`, code: 'custom', message }],
  });

function isPrismaError(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

async function assertCategory(
  tx: DatabaseTransaction,
  userId: string,
  categoryId: string | null,
): Promise<void> {
  if (categoryId === null) return;
  const found = await tx.habitCategory.count({ where: { id: categoryId, userId } });
  if (found === 0) throw new TaskNotFoundError('category');
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(['todo', 'in_progress']);

/** True while the series is not stopped. */
async function seriesIsOpen(
  tx: DatabaseTransaction,
  userId: string,
  seriesId: string,
): Promise<boolean> {
  return (
    (await tx.taskRecurrenceSeries.count({ where: { id: seriesId, userId, stoppedAt: null } })) > 0
  );
}

/** Locks one of the user's tasks (`FOR UPDATE`) and returns it, or `null`. */
async function lockTaskRow(
  tx: DatabaseTransaction,
  userId: string,
  taskId: string,
  options: { deleted?: 'exclude' | 'include' } = {},
): Promise<TaskRow | null> {
  const locked = await tx.$queryRaw<{ id: string; deleted: boolean }[]>`
    SELECT id, deleted_at IS NOT NULL AS deleted FROM tasks
    WHERE id = ${taskId}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  const hit = locked[0];
  if (!hit || (hit.deleted && options.deleted !== 'include')) return null;
  return tx.task.findUniqueOrThrow({ where: { id: hit.id } });
}

/** Loads tasks with their relations and subtask counts, in the order of `rows`. */
async function hydrate(
  db: DatabaseTransaction,
  userId: string,
  rows: TaskRowWithRelations[],
): Promise<Task[]> {
  const parents = rows.filter((r) => r.parentId === null).map((r) => r.id);
  let counts = new Map<string, { total: number; completed: number }>();
  if (parents.length > 0) {
    const groups = await db.task.groupBy({
      by: ['parentId', 'status'],
      where: { userId, parentId: { in: parents }, deletedAt: null },
      _count: { _all: true },
    });
    counts = subtaskCountsByParent(groups);
  }
  return rows.map((row) => toTask(row, counts.get(row.id) ?? NO_SUBTASKS));
}

async function readTask(db: DatabaseTransaction, userId: string, taskId: string): Promise<Task> {
  const row = await db.task.findUniqueOrThrow({ where: { id: taskId }, include: TASK_INCLUDE });
  const [task] = await hydrate(db, userId, [row]);
  return task!;
}

/** Finds or creates the user's tags for `names` (case-insensitive), within the per-user cap. */
async function resolveTags(
  tx: DatabaseTransaction,
  userId: string,
  names: string[],
): Promise<string[]> {
  if (names.length === 0) return [];
  const wanted = names.map((name) => ({ name, nameKey: taskTagKey(name) }));
  const keys = wanted.map((w) => w.nameKey);
  const existing = await tx.taskTag.findMany({
    where: { userId, nameKey: { in: keys } },
    select: { id: true, nameKey: true },
  });
  const missing = wanted.filter((w) => !existing.some((e) => e.nameKey === w.nameKey));
  if (missing.length > 0) {
    const count = await tx.taskTag.count({ where: { userId } });
    if (count + missing.length > TASK_TAGS_PER_USER_MAX) {
      throw conflict(
        'tag_limit',
        `A user keeps at most ${TASK_TAGS_PER_USER_MAX} tags.`,
        TASK_TAGS_PER_USER_MAX,
      );
    }
    await tx.taskTag.createMany({
      data: missing.map((m) => ({ userId, name: m.name, nameKey: m.nameKey })),
      skipDuplicates: true, // a concurrent request created it: reuse
    });
  }
  const all = await tx.taskTag.findMany({
    where: { userId, nameKey: { in: keys } },
    select: { id: true },
  });
  return all.map((t) => t.id);
}

async function setTags(
  tx: DatabaseTransaction,
  userId: string,
  taskId: string,
  tagIds: string[],
): Promise<void> {
  await tx.taskTagLink.deleteMany({ where: { taskId, tagId: { notIn: tagIds } } });
  if (tagIds.length > 0) {
    await tx.taskTagLink.createMany({
      data: tagIds.map((tagId) => ({ taskId, tagId, userId })),
      skipDuplicates: true,
    });
  }
}

const PRIORITY_DESC: Prisma.TaskOrderByWithRelationInput[] = [
  { priority: 'desc' },
  { dueDate: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'desc' },
  { id: 'asc' },
];
const DUE_DATE_ASC: Prisma.TaskOrderByWithRelationInput[] = [
  { dueDate: { sort: 'asc', nulls: 'last' } },
  { priority: 'desc' },
  { createdAt: 'desc' },
  { id: 'asc' },
];
const CREATED_DESC: Prisma.TaskOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];

/**
 * Tasks (backlog P4-04, ADR-0040): create (with tags and a checklist), list (filters, search,
 * sorts), read, edit (status and tags included), archive / restore, soft delete / undelete within
 * {@link TASK_DELETED_RESTORE_DAYS} days, one level of subtasks (archive and delete of a parent
 * carry its subtasks), checklist items (add, edit, delete, reorder) and the user's tags (list,
 * rename, delete). Owner-scoped: another user's task is indistinguishable from a missing one.
 * Every task write locks the task row (`FOR UPDATE`); an optional `expectedVersion` refuses a
 * write after a concurrent one with `VERSION_CONFLICT`, except a write that changes nothing.
 * Archived tasks are read-only (`TASK_ARCHIVED`) until restored; they can still be deleted.
 */
@Injectable()
export class TaskService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    userId: string,
    query: TaskListQuery,
    options: { now?: Date } = {},
  ): Promise<TaskList> {
    const now = options.now ?? new Date();
    const stateWhere: Prisma.TaskWhereInput =
      query.state === 'active'
        ? { archivedAt: null, deletedAt: null }
        : query.state === 'archived'
          ? { archivedAt: { not: null }, deletedAt: null }
          : { deletedAt: { gte: new Date(now.getTime() - TASK_DELETED_RESTORE_MS) } };
    const due: Prisma.DateTimeNullableFilter = {};
    if (query.dueFrom !== undefined) due.gte = toDbDate(query.dueFrom);
    if (query.dueTo !== undefined) due.lte = toDbDate(query.dueTo);
    const rows = await this.prisma.task.findMany({
      where: {
        userId,
        ...stateWhere,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.priority === undefined ? {} : { priority: query.priority }),
        ...(query.quadrant === undefined ? {} : quadrantWhere(query.quadrant)),
        ...(query.categoryId === undefined
          ? {}
          : { categoryId: query.categoryId === 'none' ? null : query.categoryId.toLowerCase() }),
        ...(query.goalId === undefined
          ? {}
          : { goalId: query.goalId === 'none' ? null : query.goalId.toLowerCase() }),
        ...(query.parentId === undefined
          ? {}
          : { parentId: query.parentId === 'none' ? null : query.parentId.toLowerCase() }),
        ...(query.tagId === undefined
          ? {}
          : { tagLinks: { some: { tagId: query.tagId.toLowerCase() } } }),
        ...(Object.keys(due).length === 0 ? {} : { dueDate: due }),
        ...(query.q === undefined
          ? {}
          : { title: { contains: escapeLike(query.q), mode: 'insensitive' } }),
      },
      include: TASK_INCLUDE,
      orderBy:
        query.sort === 'priority'
          ? PRIORITY_DESC
          : query.sort === 'due_date'
            ? DUE_DATE_ASC
            : CREATED_DESC,
      take: TASK_LIST_MAX + 1,
    });
    const page = rows.slice(0, TASK_LIST_MAX);
    return {
      data: await hydrate(this.prisma, userId, page),
      truncated: rows.length > TASK_LIST_MAX,
    };
  }

  /** One of the user's tasks (archived included, deleted not). */
  async get(userId: string, taskId: string): Promise<Task> {
    if (!UUID.test(taskId)) throw new TaskNotFoundError();
    const row = await this.prisma.task.findFirst({
      where: { id: taskId.toLowerCase(), userId, deletedAt: null },
      include: TASK_INCLUDE,
    });
    if (!row) throw new TaskNotFoundError();
    const [task] = await hydrate(this.prisma, userId, [row]);
    return task!;
  }

  /** Creates a task, or a subtask of one of the user's top-level tasks. */
  async create(
    userId: string,
    request: TaskCreateRequest,
    options: { now?: Date } = {},
  ): Promise<Task> {
    const now = options.now ?? new Date();
    try {
      return await this.prisma.$transaction((tx) => this.createWithin(tx, userId, request, now));
    } catch (error) {
      // The category or parent vanished concurrently.
      if (isPrismaError(error, FOREIGN_KEY_VIOLATION)) throw new TaskNotFoundError('category');
      throw error;
    }
  }

  /**
   * `create` inside the caller's transaction (P5-04, ADR-0052: a quick capture becomes a task in
   * the same transaction that marks it converted). Same rules and errors as `create`.
   */
  async createWithin(
    tx: DatabaseTransaction,
    userId: string,
    request: TaskCreateRequest,
    now: Date = new Date(),
  ): Promise<Task> {
    const parentId = request.parentId?.toLowerCase() ?? null;
    if (parentId !== null) {
      const parent = await lockTaskRow(tx, userId, parentId);
      if (!parent) throw new TaskNotFoundError('parent');
      if (parent.parentId !== null) {
        throw invalidInput('parentId', 'A subtask cannot have subtasks');
      }
      if (parent.archivedAt !== null) throw archived();
      const siblings = await tx.task.count({ where: { parentId, userId } });
      if (siblings >= TASK_SUBTASKS_MAX) {
        throw conflict(
          'subtask_limit',
          `A task holds at most ${TASK_SUBTASKS_MAX} subtasks.`,
          TASK_SUBTASKS_MAX,
        );
      }
    }
    const categoryId = request.categoryId?.toLowerCase() ?? null;
    await assertCategory(tx, userId, categoryId);
    const goalId = request.goalId?.toLowerCase() ?? null;
    if (goalId !== null) {
      if (parentId !== null) throw invalidInput('goalId', SUBTASK_GOAL_MESSAGE);
      await assertLinkableGoal(tx, userId, goalId);
    }
    const tagIds = await resolveTags(tx, userId, request.tags);
    let series: { id: string; anchorDate: string } | null = null;
    if (request.recurrence !== null) {
      if (parentId !== null) throw invalidInput('recurrence', SUBTASK_RECURRENCE_MESSAGE);
      const anchorDate = request.dueDate ?? request.startDate;
      if (anchorDate === null) throw invalidInput('recurrence', 'A repeating task needs a date');
      const created = await createSeries(tx, userId, request.recurrence, anchorDate);
      series = { id: created.id, anchorDate };
    }
    const row = await tx.task.create({
      data: {
        userId,
        parentId,
        categoryId,
        goalId,
        title: request.title,
        notes: request.notes,
        status: request.status,
        priority: request.priority,
        urgent: request.urgent,
        important: request.important,
        startDate: request.startDate === null ? null : toDbDate(request.startDate),
        dueDate: request.dueDate === null ? null : toDbDate(request.dueDate),
        estimatedMinutes: request.estimatedMinutes,
        actualMinutes: request.actualMinutes,
        completedAt: request.status === 'completed' ? now : null,
        recurrenceSeriesId: series?.id ?? null,
        recurrenceDate: series === null ? null : toDbDate(series.anchorDate),
        reminders: request.reminders as unknown as Prisma.InputJsonValue,
      },
    });
    if (request.checklist.length > 0) {
      await tx.taskChecklistItem.createMany({
        data: request.checklist.map((item, position) => ({
          taskId: row.id,
          userId,
          title: item.title,
          done: item.done,
          position,
        })),
      });
    }
    await setTags(tx, userId, row.id, tagIds);
    return readTask(tx, userId, row.id);
  }

  /** Edits a task; an edit that changes nothing answers the task as is. */
  async update(
    userId: string,
    taskId: string,
    request: TaskUpdateRequest,
    options: { now?: Date } = {},
  ): Promise<Task> {
    if (!UUID.test(taskId)) throw new TaskNotFoundError();
    const now = options.now ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await lockTaskRow(tx, userId, taskId.toLowerCase());
        if (!row) throw new TaskNotFoundError();
        const current = await readTask(tx, userId, row.id);
        const merged = {
          title: request.title ?? current.title,
          notes: request.notes === undefined ? current.notes : request.notes,
          categoryId:
            request.categoryId === undefined
              ? current.categoryId
              : (request.categoryId?.toLowerCase() ?? null),
          goalId:
            request.goalId === undefined ? current.goalId : (request.goalId?.toLowerCase() ?? null),
          status: request.status ?? current.status,
          priority: request.priority ?? current.priority,
          urgent: request.urgent === undefined ? current.urgent : request.urgent,
          important: request.important === undefined ? current.important : request.important,
          startDate: request.startDate === undefined ? current.startDate : request.startDate,
          dueDate: request.dueDate === undefined ? current.dueDate : request.dueDate,
          estimatedMinutes:
            request.estimatedMinutes === undefined
              ? current.estimatedMinutes
              : request.estimatedMinutes,
          actualMinutes:
            request.actualMinutes === undefined ? current.actualMinutes : request.actualMinutes,
        };
        const changed = (Object.keys(merged) as (keyof typeof merged)[]).filter(
          (key) => merged[key] !== current[key],
        );
        const remindersChanged =
          request.reminders !== undefined &&
          JSON.stringify(request.reminders) !== JSON.stringify(current.reminders);
        const seriesOpen =
          current.recurrence !== null &&
          (await seriesIsOpen(tx, userId, current.recurrence.seriesId));
        // `recurrence`: a rule (re)starts the series from this occurrence on; `null` stops it.
        let recurrenceChange: 'none' | 'stop' | 'replace' = 'none';
        if (request.recurrence === null) {
          if (current.recurrence !== null && seriesOpen) recurrenceChange = 'stop';
        } else if (request.recurrence !== undefined) {
          if (
            current.recurrence === null ||
            !seriesOpen ||
            !sameRule(current.recurrence.rule, request.recurrence)
          ) {
            recurrenceChange = 'replace';
          }
        }
        const currentKeys = current.tags.map((t) => taskTagKey(t.name)).sort();
        const nextKeys = request.tags?.map(taskTagKey).sort();
        const tagsChanged =
          nextKeys !== undefined &&
          (nextKeys.length !== currentKeys.length || nextKeys.some((k, i) => k !== currentKeys[i]));
        if (
          changed.length === 0 &&
          !tagsChanged &&
          !remindersChanged &&
          recurrenceChange === 'none'
        ) {
          return current;
        }
        if (row.archivedAt !== null) throw archived();
        if (request.expectedVersion !== undefined && request.expectedVersion !== row.version) {
          throw versionConflict(row.version);
        }
        const repeating =
          recurrenceChange === 'replace' || (recurrenceChange === 'none' && seriesOpen);
        const issues = taskRuleIssues({
          ...merged,
          recurrence: repeating ? true : null,
          reminders: request.reminders ?? current.reminders,
        });
        if (issues.length > 0) {
          throw new TaskWriteError('INVALID_INPUT', 'The task would break its rules', {
            issues: issues.map((issue) => ({
              field: `body.${issue.path[0]}`,
              code: 'custom',
              message: issue.message,
            })),
          });
        }
        if (changed.includes('categoryId')) await assertCategory(tx, userId, merged.categoryId);
        if (changed.includes('goalId') && merged.goalId !== null) {
          if (row.parentId !== null) throw invalidInput('goalId', SUBTASK_GOAL_MESSAGE);
          await assertLinkableGoal(tx, userId, merged.goalId);
        }
        if (tagsChanged) {
          await setTags(tx, userId, row.id, await resolveTags(tx, userId, request.tags!));
        }
        if (recurrenceChange === 'replace' && row.parentId !== null) {
          throw invalidInput('recurrence', SUBTASK_RECURRENCE_MESSAGE);
        }
        let seriesFields: { recurrenceSeriesId: string; recurrenceDate: Date } | undefined;
        if (recurrenceChange === 'stop' && current.recurrence !== null) {
          await stopSeries(tx, userId, current.recurrence.seriesId, now);
        } else if (recurrenceChange === 'replace') {
          // "This and future": a new series from this occurrence on; the old one stops here.
          if (current.recurrence !== null) {
            await stopSeries(tx, userId, current.recurrence.seriesId, now);
          }
          const anchorDate = (merged.dueDate ?? merged.startDate)!;
          const created = await createSeries(tx, userId, request.recurrence!, anchorDate);
          seriesFields = { recurrenceSeriesId: created.id, recurrenceDate: toDbDate(anchorDate) };
        }
        const status = applyTaskStatus(row, merged.status, now);
        await tx.task.update({
          where: { id: row.id },
          data: {
            ...seriesFields,
            ...(remindersChanged
              ? { reminders: request.reminders as unknown as Prisma.InputJsonValue }
              : {}),
            title: merged.title,
            notes: merged.notes,
            categoryId: merged.categoryId,
            goalId: merged.goalId,
            status: status.status,
            completedAt: status.completedAt,
            priority: merged.priority,
            urgent: merged.urgent,
            important: merged.important,
            startDate: merged.startDate === null ? null : toDbDate(merged.startDate),
            dueDate: merged.dueDate === null ? null : toDbDate(merged.dueDate),
            estimatedMinutes: merged.estimatedMinutes,
            actualMinutes: merged.actualMinutes,
            version: { increment: 1 },
          },
        });
        // Closing an occurrence of a series creates the next one (once; ADR-0044).
        if (OPEN_STATUSES.has(row.status) && !OPEN_STATUSES.has(status.status)) {
          const updated = await tx.task.findUniqueOrThrow({ where: { id: row.id } });
          await handOver(tx, userId, updated, now);
        }
        return readTask(tx, userId, row.id);
      });
    } catch (error) {
      if (isPrismaError(error, FOREIGN_KEY_VIOLATION)) throw new TaskNotFoundError('category');
      throw error;
    }
  }

  /** Archives a task (read-only, out of the active list) and its active subtasks. */
  archive(userId: string, taskId: string, expectedVersion?: number, options: { now?: Date } = {}) {
    const now = options.now ?? new Date();
    return this.changeState(userId, taskId, expectedVersion, async (tx, row) => {
      if (row.archivedAt !== null) return null;
      return async () => {
        await tx.task.updateMany({
          where: { parentId: row.id, userId, archivedAt: null, deletedAt: null },
          data: { archivedAt: now, version: { increment: 1 } },
        });
        return { archivedAt: now };
      };
    });
  }

  /**
   * Restores an archived task and the subtasks archived with it; a no-op for an active task. A
   * subtask of an archived task cannot be restored on its own (`CONFLICT` `parent_archived`).
   */
  restore(userId: string, taskId: string, expectedVersion?: number) {
    return this.changeState(userId, taskId, expectedVersion, async (tx, row) => {
      if (row.archivedAt === null) return null;
      if (row.parentId !== null) {
        const parent = await tx.task.findUniqueOrThrow({ where: { id: row.parentId } });
        if (parent.archivedAt !== null) {
          throw conflict('parent_archived', 'Restore the parent task first.');
        }
      }
      const when = row.archivedAt;
      return async () => {
        await tx.task.updateMany({
          where: { parentId: row.id, userId, archivedAt: when, deletedAt: null },
          data: { archivedAt: null, version: { increment: 1 } },
        });
        return { archivedAt: null };
      };
    });
  }

  /**
   * Soft-deletes a task and its subtasks: hidden everywhere (404) but the deleted list and the
   * export, restorable for {@link TASK_DELETED_RESTORE_DAYS} days. Deleting it again is a no-op.
   */
  async delete(
    userId: string,
    taskId: string,
    expectedVersion?: number,
    options: { now?: Date } = {},
  ): Promise<void> {
    const now = options.now ?? new Date();
    await this.changeState(
      userId,
      taskId,
      expectedVersion,
      async (tx, row) => {
        if (row.deletedAt !== null) return null;
        return async () => {
          await tx.task.updateMany({
            where: { parentId: row.id, userId, deletedAt: null },
            data: { deletedAt: now, version: { increment: 1 } },
          });
          return { deletedAt: now };
        };
      },
      { deleted: 'include', now },
    );
  }

  /**
   * Brings a deleted task back (inside the window) as it was, with the subtasks deleted with it.
   * A subtask of a deleted task cannot come back on its own (`CONFLICT` `parent_deleted`).
   */
  undelete(
    userId: string,
    taskId: string,
    expectedVersion?: number,
    options: { now?: Date } = {},
  ): Promise<Task> {
    const now = options.now ?? new Date();
    return this.changeState(
      userId,
      taskId,
      expectedVersion,
      async (tx, row) => {
        if (row.deletedAt === null) return null;
        if (row.parentId !== null) {
          const parent = await tx.task.findUniqueOrThrow({ where: { id: row.parentId } });
          if (parent.deletedAt !== null) {
            throw conflict('parent_deleted', 'Undelete the parent task first.');
          }
        }
        const when = row.deletedAt;
        return async () => {
          await tx.task.updateMany({
            where: { parentId: row.id, userId, deletedAt: when },
            data: { deletedAt: null, version: { increment: 1 } },
          });
          return { deletedAt: null };
        };
      },
      { deleted: 'include', now },
    );
  }

  /** Appends a checklist item (at most {@link TASK_CHECKLIST_MAX} per task). */
  addChecklistItem(
    userId: string,
    taskId: string,
    request: TaskChecklistItemCreateRequest,
  ): Promise<Task> {
    return this.writeTask(userId, taskId, request.expectedVersion, async (tx, row) => {
      const stats = await tx.taskChecklistItem.aggregate({
        where: { taskId: row.id },
        _count: { _all: true },
        _max: { position: true },
      });
      if (stats._count._all >= TASK_CHECKLIST_MAX) {
        throw conflict(
          'checklist_limit',
          `A task holds at most ${TASK_CHECKLIST_MAX} checklist items.`,
          TASK_CHECKLIST_MAX,
        );
      }
      return async () => {
        await tx.taskChecklistItem.create({
          data: {
            taskId: row.id,
            userId,
            title: request.title,
            done: request.done,
            position: (stats._max.position ?? -1) + 1,
          },
        });
      };
    });
  }

  /** Renames and/or ticks a checklist item. */
  updateChecklistItem(
    userId: string,
    taskId: string,
    itemId: string,
    request: TaskChecklistItemUpdateRequest,
  ): Promise<Task> {
    return this.writeTask(userId, taskId, request.expectedVersion, async (tx, row) => {
      const item = UUID.test(itemId)
        ? await tx.taskChecklistItem.findFirst({
            where: { id: itemId.toLowerCase(), taskId: row.id },
          })
        : null;
      if (!item) throw new TaskNotFoundError('checklist_item');
      const title = request.title ?? item.title;
      const done = request.done ?? item.done;
      if (title === item.title && done === item.done) return null;
      return async () => {
        await tx.taskChecklistItem.update({ where: { id: item.id }, data: { title, done } });
      };
    });
  }

  /** Removes a checklist item. */
  deleteChecklistItem(
    userId: string,
    taskId: string,
    itemId: string,
    expectedVersion?: number,
  ): Promise<Task> {
    return this.writeTask(userId, taskId, expectedVersion, async (tx, row) => {
      const item = UUID.test(itemId)
        ? await tx.taskChecklistItem.findFirst({
            where: { id: itemId.toLowerCase(), taskId: row.id },
          })
        : null;
      if (!item) throw new TaskNotFoundError('checklist_item');
      return async () => {
        await tx.taskChecklistItem.delete({ where: { id: item.id } });
      };
    });
  }

  /** Puts the checklist in the given order; it must list every current item exactly once. */
  reorderChecklist(
    userId: string,
    taskId: string,
    request: TaskChecklistOrderRequest,
  ): Promise<Task> {
    return this.writeTask(userId, taskId, request.expectedVersion, async (tx, row) => {
      const items = await tx.taskChecklistItem.findMany({
        where: { taskId: row.id },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      const wanted = request.itemIds.map((id) => id.toLowerCase());
      const current = items.map((i) => i.id);
      if (wanted.length !== current.length || wanted.some((id) => !current.includes(id))) {
        throw new TaskWriteError(
          'ORDER_MISMATCH',
          'The order does not list exactly the current checklist items',
        );
      }
      if (wanted.every((id, i) => id === current[i])) return null;
      return async () => {
        for (const [position, id] of wanted.entries()) {
          await tx.taskChecklistItem.update({ where: { id }, data: { position } });
        }
      };
    });
  }

  /** Every tag of the user, by name, with how many of their non-deleted tasks carry it. */
  async listTags(userId: string): Promise<TaskTagList> {
    const tags = await this.prisma.taskTag.findMany({
      where: { userId },
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
      include: { _count: { select: { links: { where: { task: { deletedAt: null } } } } } },
    });
    return { data: tags.map((t) => toTaskTag(t, t._count.links)) };
  }

  /** Renames a tag (it stays on its tasks); a name another tag has → `TAG_NAME_TAKEN`. */
  async renameTag(userId: string, tagId: string, request: TaskTagRenameRequest): Promise<TaskTag> {
    if (!UUID.test(tagId)) throw new TaskNotFoundError('tag');
    const id = tagId.toLowerCase();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const tag = await tx.taskTag.findFirst({ where: { id, userId } });
        if (!tag) throw new TaskNotFoundError('tag');
        const nameKey = taskTagKey(request.name);
        if (nameKey !== tag.nameKey) {
          const taken = await tx.taskTag.count({ where: { userId, nameKey } });
          if (taken > 0) throw tagNameTaken();
        }
        const updated =
          request.name === tag.name
            ? tag
            : await tx.taskTag.update({ where: { id }, data: { name: request.name, nameKey } });
        const count = await tx.taskTagLink.count({
          where: { tagId: id, task: { deletedAt: null } },
        });
        return toTaskTag(updated, count);
      });
    } catch (error) {
      if (isPrismaError(error, UNIQUE_VIOLATION)) throw tagNameTaken();
      throw error;
    }
  }

  /** Deletes a tag and removes it from every task (task versions are not changed). */
  async deleteTag(userId: string, tagId: string): Promise<void> {
    if (!UUID.test(tagId)) throw new TaskNotFoundError('tag');
    const { count } = await this.prisma.taskTag.deleteMany({
      where: { id: tagId.toLowerCase(), userId },
    });
    if (count === 0) throw new TaskNotFoundError('tag');
  }

  /**
   * A write to one of the user's writable tasks (not deleted, not archived) that bumps its
   * version: `plan` checks and returns the work, or `null` for a no-op (answered as is, no
   * version check).
   */
  private async writeTask(
    userId: string,
    taskId: string,
    expectedVersion: number | undefined,
    plan: (tx: DatabaseTransaction, row: TaskRow) => Promise<(() => Promise<void>) | null>,
  ): Promise<Task> {
    if (!UUID.test(taskId)) throw new TaskNotFoundError();
    return this.prisma.$transaction(async (tx) => {
      const row = await lockTaskRow(tx, userId, taskId.toLowerCase());
      if (!row) throw new TaskNotFoundError();
      if (row.archivedAt !== null) throw archived();
      const work = await plan(tx, row);
      if (work === null) return readTask(tx, userId, row.id);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      await work();
      await tx.task.update({ where: { id: row.id }, data: { version: { increment: 1 } } });
      return readTask(tx, userId, row.id);
    });
  }

  private async changeState(
    userId: string,
    taskId: string,
    expectedVersion: number | undefined,
    plan: (
      tx: DatabaseTransaction,
      row: TaskRow,
    ) => Promise<(() => Promise<Prisma.TaskUpdateInput>) | null>,
    options: { deleted?: 'include'; now?: Date } = {},
  ): Promise<Task> {
    if (!UUID.test(taskId)) throw new TaskNotFoundError();
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const row = await lockTaskRow(tx, userId, taskId.toLowerCase(), {
        deleted: options.deleted ?? 'exclude',
      });
      if (
        !row ||
        (row.deletedAt !== null &&
          row.deletedAt.getTime() < now.getTime() - TASK_DELETED_RESTORE_MS)
      ) {
        throw new TaskNotFoundError();
      }
      const work = await plan(tx, row);
      if (work === null) return readTask(tx, userId, row.id);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      const data = await work();
      await tx.task.update({ where: { id: row.id }, data: { ...data, version: { increment: 1 } } });
      return readTask(tx, userId, row.id);
    });
  }
}

/** Prisma passes `contains` into `ILIKE` unescaped: make `%`, `_` and `\\` literal. */
/** The `where` of the `quadrant` list filter (P4-08, ADR-0046). */
export function quadrantWhere(filter: TaskQuadrantFilter): Prisma.TaskWhereInput {
  if (filter === 'unclassified') return { urgent: null, important: null };
  const flags = taskQuadrantFlags(filter);
  return { urgent: flags.urgent, important: flags.important };
}

export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function tagNameTaken(): TaskWriteError {
  return new TaskWriteError('TAG_NAME_TAKEN', 'You already have a tag with this name');
}

function toTaskTag(tag: { id: string; name: string; createdAt: Date }, taskCount: number): TaskTag {
  return { id: tag.id, name: tag.name, taskCount, createdAt: tag.createdAt.toISOString() };
}
