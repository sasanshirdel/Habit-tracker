import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { toCapture } from './capture.service.js';

/**
 * The captures section (`captures`) of the user's data export (P5-04, ADR-0025, ADR-0052): every
 * capture — in the inbox, converted or discarded — with its text. Account deletion needs nothing
 * here: the table cascades from `users`.
 */
@Injectable()
export class CapturesDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'captures';
  readonly tables = { captures: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.capture.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return { captures: rows.map(toCapture) };
  }
}
