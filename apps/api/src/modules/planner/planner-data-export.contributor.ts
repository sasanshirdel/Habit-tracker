import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { toAvailability, toPlannerBlock } from './planner.service.js';

/**
 * The planner's section (`planner`) of the user's data export (P4-07, ADR-0025, ADR-0045): every
 * block and the saved available hours. Account deletion needs nothing here: both tables cascade
 * from `users`.
 */
@Injectable()
export class PlannerDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'planner';
  readonly tables = { planner_blocks: 'included', planner_availability: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const blocks = await db.plannerBlock.findMany({
      where: { userId },
      include: {
        task: {
          select: {
            id: true,
            title: true,
            status: true,
            dueDate: true,
            estimatedMinutes: true,
            archivedAt: true,
            deletedAt: true,
          },
        },
      },
      orderBy: [{ date: 'asc' }, { startMinute: 'asc' }, { id: 'asc' }],
    });
    const hours = await db.plannerAvailability.findMany({ where: { userId } });
    return {
      // The task itself is in the `tasks` section; the block keeps only its id.
      blocks: blocks.map((row) => {
        const { task: _task, ...block } = toPlannerBlock(row);
        return block;
      }),
      availability: toAvailability(hours),
    };
  }
}
