/**
 * The one-time dictation notice (ADR-0054 §3). Before the first `start()` the user reads where the
 * audio goes and agrees. "Remember my choice" keeps the agreement in this browser's
 * `localStorage` (per device, no server preference: the notice is about this browser's speech
 * service, and nothing about audio is stored server-side); without it the agreement lasts until the
 * page is reloaded. Clearing the site's data shows the notice again; the microphone permission
 * itself stays with the browser.
 */

export const VOICE_CONSENT_KEY = 'habit.voice.consent';
const VOICE_CONSENT_VALUE = 'v1';

let sessionConsent = false;

export function hasVoiceConsent(): boolean {
  if (sessionConsent) return true;
  try {
    return window.localStorage.getItem(VOICE_CONSENT_KEY) === VOICE_CONSENT_VALUE;
  } catch {
    return false;
  }
}

export function giveVoiceConsent(remember: boolean): void {
  sessionConsent = true;
  if (!remember) return;
  try {
    window.localStorage.setItem(VOICE_CONSENT_KEY, VOICE_CONSENT_VALUE);
  } catch {
    // Storage blocked: the agreement still holds until reload.
  }
}

/** Test helper: forget the in-memory agreement. */
export function resetVoiceConsentForTests(): void {
  sessionConsent = false;
}
