/**
 * Public surface of the recommendations feature module (ADR-0006: other code imports only this
 * file).
 *
 * P6-04 (ADR-0058): the lifecycle of insights under `/recommendations` (list, sync, transition
 * with feedback) and the `recommendations` export section.
 * P6-05 (ADR-0059): improvement experiments under `/experiments` and the hourly
 * `experiments.advance` job (`RecommendationsJobsModule`, `EXPERIMENT_SCHEDULES`).
 */
export {
  EXPERIMENT_JOB_POLICY,
  EXPERIMENT_SCHEDULES,
  EXPERIMENTS_ADVANCE_JOB,
  EXPERIMENTS_ADVANCE_SCHEDULE,
  ExperimentsAdvanceHandler,
} from './experiments-jobs.js';
export { RecommendationsDataExportContributor } from './recommendations-data-export.contributor.js';
export { RecommendationsJobsModule, RecommendationsModule } from './recommendations.module.js';
