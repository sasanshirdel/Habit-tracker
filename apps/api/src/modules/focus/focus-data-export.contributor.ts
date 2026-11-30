import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { toFocusSession, toFocusSettings } from './focus.service.js';

/**
 * The focus section (`focus`) of the user's data export (P5-01, ADR-0025, ADR-0049): the timer
 * settings (or the defaults) and every session with its links. Account deletion needs nothing
 * here: both tables cascade from `users`.
 */
@Injectable()
export class FocusDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'focus';
  readonly tables = { focus_settings: 'included', focus_sessions: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const [settings, sessions] = await Promise.all([
      db.focusSettings.findUnique({ where: { userId } }),
      db.focusSession.findMany({
        where: { userId },
        include: {
          task: { select: { id: true, title: true } },
          goal: { select: { id: true, title: true } },
        },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return { settings: toFocusSettings(settings), sessions: sessions.map(toFocusSession) };
  }
}
