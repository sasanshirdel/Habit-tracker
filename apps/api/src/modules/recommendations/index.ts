/**
 * Public surface of the recommendations feature module (ADR-0006: other code imports only this
 * file).
 *
 * P6-04 (ADR-0058): the lifecycle of insights under `/recommendations` (list, sync, transition
 * with feedback) and the `recommendations` export section.
 */
export { RecommendationsDataExportContributor } from './recommendations-data-export.contributor.js';
export { RecommendationsModule } from './recommendations.module.js';
