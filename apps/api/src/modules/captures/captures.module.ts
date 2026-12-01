import { Module } from '@nestjs/common';
import { TasksModule } from '../tasks/index.js';
import { CaptureService } from './capture.service.js';
import { CapturesController } from './captures.controller.js';
import { CapturesDataExportContributor } from './captures-data-export.contributor.js';

/**
 * Quick capture feature module (backlog P5-04, ADR-0052): the `captures` table, its API under
 * `/captures` and the `captures` export section. Converting writes through the tasks module's
 * `TaskService.createWithin` and the journal module's write-only `createJournalEntryWithin`.
 */
@Module({
  imports: [TasksModule],
  controllers: [CapturesController],
  providers: [CaptureService, CapturesDataExportContributor],
})
export class CapturesModule {}
