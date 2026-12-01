/**
 * Server-side transcription seam (backlog P5-06, ADR-0054 §4). **Interface only — nothing calls it
 * and no route exposes it.** Dictation today runs entirely in the browser (Web Speech API); the app
 * never receives audio. If the owner later chooses a speech provider (e.g. a hosted or self-hosted
 * Whisper; ROADMAP decision #44), an adapter implements this interface, and a new ADR covers the
 * provider's data processing, consent, retention (none by default) and the upload route.
 *
 * Rules for any future adapter:
 * - audio is processed in memory and never written to disk, the database, logs or job payloads;
 * - the provider key stays server-side (env var, validated config), never sent to the browser;
 * - only the transcript is returned; the user still reviews it before anything is saved.
 */

/** Languages the product dictates in (BCP 47). */
export type TranscriptionLanguage = 'fa-IR' | 'en-US';

export interface TranscriptionRequest {
  /** Raw audio bytes, held in memory for the duration of the call only. */
  audio: Uint8Array;
  /** MIME type of `audio`, e.g. `audio/webm;codecs=opus`. */
  mimeType: string;
  language: TranscriptionLanguage;
}

export type TranscriptionResult =
  | { status: 'ok'; text: string }
  | { status: 'disabled' }
  | { status: 'failed'; code: 'PROVIDER_ERROR' | 'UNSUPPORTED_AUDIO' | 'TOO_LONG' };

export interface TranscriptionProvider {
  /** Stable id for logs and config (`disabled`, later e.g. `whisper`). */
  readonly id: string;
  readonly enabled: boolean;
  transcribe(request: TranscriptionRequest): Promise<TranscriptionResult>;
}

/**
 * The default: no provider is configured, so nothing is transcribed and no network call is made.
 * The audio is not read, kept or forwarded.
 */
export class DisabledTranscriptionProvider implements TranscriptionProvider {
  readonly id = 'disabled';
  readonly enabled = false;

  transcribe(_request: TranscriptionRequest): Promise<TranscriptionResult> {
    return Promise.resolve({ status: 'disabled' });
  }
}
