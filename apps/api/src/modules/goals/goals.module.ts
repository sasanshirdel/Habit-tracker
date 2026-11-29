import { Module } from '@nestjs/common';
import { GoalPurgeHandler, GoalPurgeService } from './goal-purge.js';
import { GoalService } from './goal.service.js';
import { GoalsController } from './goals.controller.js';
import { GoalsDataExportContributor } from './goals-data-export.contributor.js';

/**
 * Goals feature module (backlog P4-01, ADR-0039): the `goals` table, its API under `/goals` and
 * its data-export section. Categories are the user's habit categories (one list of life areas).
 * Milestones and progress history are P4-02; links to habits and tasks P4-03.
 */
@Module({
  controllers: [GoalsController],
  providers: [GoalService, GoalsDataExportContributor],
  exports: [GoalService],
})
export class GoalsModule {}

/** Worker-side part: the daily purge of deleted goals (registered by `WorkerModule`). */
@Module({
  providers: [GoalPurgeService, GoalPurgeHandler],
  exports: [GoalPurgeHandler],
})
export class GoalsJobsModule {}
