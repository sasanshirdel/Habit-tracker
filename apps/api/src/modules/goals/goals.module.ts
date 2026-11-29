import { Module } from '@nestjs/common';
import { GoalLinksController } from './goal-links.controller.js';
import { GoalLinksService } from './goal-links.service.js';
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
 * `/goals/{goalId}/…`; the habits and tasks linked to a goal (P4-03, ADR-0042) are read at
 * `/goals/{goalId}/links` and written on the habit or task.
 */
@Module({
  controllers: [GoalsController, GoalProgressController, GoalLinksController],
  providers: [GoalService, GoalProgressService, GoalLinksService, GoalsDataExportContributor],
  exports: [GoalService, GoalProgressService],
})
export class GoalsModule {}

/** Worker-side part: the daily purge of deleted goals (registered by `WorkerModule`). */
@Module({
  providers: [GoalPurgeService, GoalPurgeHandler],
  exports: [GoalPurgeHandler],
})
export class GoalsJobsModule {}
