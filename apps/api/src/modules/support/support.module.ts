import { Module } from '@nestjs/common';
import { SupportController } from './support.controller.js';
import { SupportDataExportContributor } from './support-data-export.contributor.js';
import { SupportService } from './support.service.js';

/**
 * Support tickets, customer side (backlog P10-11 part 1, ADR-0098): the `support_tickets` /
 * `support_messages` tables, the API under `/support/tickets` and the `support` export section.
 * The admin side (`/admin/support`) lives in the admin module and reads the tables directly.
 */
@Module({
  controllers: [SupportController],
  providers: [SupportService, SupportDataExportContributor],
})
export class SupportModule {}
