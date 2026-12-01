/**
 * Public surface of the transcription seam (ADR-0006: other code imports only this file).
 *
 * P5-06 (ADR-0054): a documented `TranscriptionProvider` interface with a disabled default. No Nest
 * module, route, env var or network call until the owner chooses a provider (ROADMAP #44).
 */
export {
  DisabledTranscriptionProvider,
  type TranscriptionLanguage,
  type TranscriptionProvider,
  type TranscriptionRequest,
  type TranscriptionResult,
} from './transcription.provider.js';
