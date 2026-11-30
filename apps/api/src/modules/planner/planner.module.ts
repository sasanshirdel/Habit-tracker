import { Module } from '@nestjs/common';
import { PlannerController } from './planner.controller.js';
import { PlannerDataExportContributor } from './planner-data-export.contributor.js';
import { PlannerService } from './planner.service.js';

/**
 * Planner feature module (backlog P4-07, ADR-0045): the `planner_blocks` and
 * `planner_availability` tables, their API under `/planner` and the `planner` export section.
 * Conflicts come from the pure engine in `@habit/habit-engine`.
 */
@Module({
  controllers: [PlannerController],
  providers: [PlannerService, PlannerDataExportContributor],
  exports: [PlannerService],
})
export class PlannerModule {}
