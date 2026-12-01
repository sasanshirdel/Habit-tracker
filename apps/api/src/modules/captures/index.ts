/**
 * Public surface of the quick-capture feature module (ADR-0006: other code imports only this file).
 *
 * P5-04 (ADR-0052): the capture inbox under `/captures` (create, list, edit, convert to a task or
 * a journal entry, discard, restore, delete) and the `captures` export section.
 */
export { CapturesDataExportContributor } from './captures-data-export.contributor.js';
export { CapturesModule } from './captures.module.js';
