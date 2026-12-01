/**
 * Public surface of the journal feature module (ADR-0006: other code imports only this file).
 *
 * P5-03 (ADR-0051): journal entries, tags, search and calendar history under `/journal`, and the
 * `journal` export section. The service is deliberately not exported: journal content is private
 * and no other module may read it (PRD §3.6).
 */
export { JournalDataExportContributor } from './journal-data-export.contributor.js';
export { JournalModule } from './journal.module.js';
