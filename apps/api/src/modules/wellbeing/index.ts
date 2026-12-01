/**
 * Public surface of the wellbeing feature module (ADR-0006: other code imports only this file).
 *
 * P5-05 (ADR-0053): opt-in mood, energy and stress check-ins under `/wellbeing`, and the
 * `wellbeing` export section. The service is deliberately not exported: wellbeing data is
 * sensitive and no other module may read it.
 */
export { WellbeingDataExportContributor } from './wellbeing-data-export.contributor.js';
export { WellbeingModule } from './wellbeing.module.js';
