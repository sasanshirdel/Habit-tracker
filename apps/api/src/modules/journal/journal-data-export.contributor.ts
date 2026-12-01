import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { ENTRY_INCLUDE, toJournalEntry } from './journal.service.js';

/**
 * The journal section (`journal`) of the user's data export (P5-03, ADR-0025, ADR-0051): every
 * entry (title, body, mood, tags) and every journal tag. The derived `search_text` is left out
 * (it is the normalised words of the title and body). Account deletion needs nothing here: every
 * table cascades from `users`.
 */
@Injectable()
export class JournalDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'journal';
  readonly tables = {
    journal_entries: 'included',
    journal_tags: 'included',
    journal_entry_tags: 'included',
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const [entries, tags] = await Promise.all([
      db.journalEntry.findMany({
        where: { userId },
        include: ENTRY_INCLUDE,
        orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
      db.journalTag.findMany({ where: { userId }, orderBy: [{ nameKey: 'asc' }, { id: 'asc' }] }),
    ]);
    return {
      entries: entries.map(toJournalEntry),
      tags: tags.map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt.toISOString() })),
    };
  }
}
