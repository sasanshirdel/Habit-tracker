/**
 * Public surface of the focus feature module (ADR-0006: other code imports only this file).
 *
 * P5-01 (ADR-0049): focus sessions and the Pomodoro timer; `FocusService` and routes under
 * `/focus`, and the `focus` export section.
 */
export {
  FocusNotFoundError,
  FocusService,
  FocusWriteError,
  toFocusSession,
  toFocusSettings,
  type FocusWriteErrorCode,
} from './focus.service.js';
export { FocusDataExportContributor } from './focus-data-export.contributor.js';
export { FocusModule } from './focus.module.js';
