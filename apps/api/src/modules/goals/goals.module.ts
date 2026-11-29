import { Module } from '@nestjs/common';
import { GoalProgressController } from './goal-progress.controller.js';
import { GoalProgressService } from './goal-progress.service.js';
import { GoalPurgeHandler, GoalPurgeService } from './goal-purge.js';
import { GoalService } from './goal.service.js';
import { GoalsController } from './goals.controller.js';
import { GoalsDataExportContributor } from './goals-data-export.contributor.js';

/**
 * Goals feature module (backlog P4-01, ADR-0039): the `goals` table, its API under `/goals` and
 * its data-export section. Categories are the user's habit categories (one list of life areas).
 * Milestones and the append-only progress history (P4-02, ADR-0041) live under
 * `/goals/{goalId}/…`; links to habits and tasks are P4-03.
 */
@Module({
  controllers: [GoalsController, GoalProgressController],
  providers: [GoalService, GoalProgressService, GoalsDataExportContributor],
  exports: [GoalService, GoalProgressService],
})
export class GoalsModule {}

/** Worker-side part: the daily purge of deleted goals (registered by `WorkerModule`). */
@Module({
  providers: [GoalPurgeService, GoalPurgeHandler],
  exports: [GoalPurgeHandler],
})
export class GoalsJobsModule {}
