import { Module } from '@nestjs/common';
import { JournalController, JournalTagsController } from './journal.controller.js';
import { JournalDataExportContributor } from './journal-data-export.contributor.js';
import { JournalService } from './journal.service.js';

/**
 * Journal feature module (backlog P5-03, ADR-0051): `journal_entries`, `journal_tags` and
 * `journal_entry_tags`, the API under `/journal`, and the `journal` export section. Private by
 * default: no other module reads journal tables (no analytics, insights, AI or admin access).
 */
@Module({
  controllers: [JournalController, JournalTagsController],
  providers: [JournalService, JournalDataExportContributor],
})
export class JournalModule {}
