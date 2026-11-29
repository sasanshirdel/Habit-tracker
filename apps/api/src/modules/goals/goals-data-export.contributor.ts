import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { toGoal } from './goal-mappers.js';

/**
 * The goals module's section (`goals`) of the user's data export (P4-01, ADR-0025, ADR-0039):
 * every stored goal of the user — archived and soft-deleted ones too (with `deletedAt`), because
 * they are still stored. Account deletion needs nothing here: `goals.user_id` cascades.
 */
@Injectable()
export class GoalsDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'goals';
  readonly tables = { goals: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const goals = await db.goal.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return { goals: goals.map(toGoal) };
  }
}
