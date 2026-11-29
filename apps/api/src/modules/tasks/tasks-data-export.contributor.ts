import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { NO_SUBTASKS, TASK_INCLUDE, toTask } from './task-mappers.js';

/**
 * The tasks module's section (`tasks`) of the user's data export (P4-04, ADR-0025, ADR-0040):
 * every stored task of the user — subtasks, archived and soft-deleted ones too (with `deletedAt`)
 * — each with its checklist and tags, plus every tag. Account deletion needs nothing here: every
 * table cascades from `users`.
 */
@Injectable()
export class TasksDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'tasks';
  readonly tables = {
    tasks: 'included',
    task_checklist_items: 'included',
    task_tags: 'included',
    task_tag_links: 'included',
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const tasks = await db.task.findMany({
      where: { userId },
      include: TASK_INCLUDE,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const tags = await db.taskTag.findMany({
      where: { userId },
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
    });
    return {
      // Subtask counts are derivable from `parentId`; the export carries the rows as stored.
      tasks: tasks.map((row) =>
        Object.fromEntries(
          Object.entries(toTask(row, NO_SUBTASKS)).filter(
            ([key]) => key !== 'subtasks' && key !== 'goal',
          ),
        ),
      ),
      tags: tags.map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt.toISOString() })),
    };
  }
}
