# ADR-0054: Voice-to-text dictation — browser speech recognition behind a provider seam, explicit notice, no audio kept

- **Status:** Accepted (P5-06)
- **Date:** 2026-12-02

## Context

Backlog P5-06 (#56). The PRD lists voice-to-text for the journal and quick capture (§3.6) and
"speech-to-text providers" among the integrations, each an independent adapter (§ Integrations).
The issue asks for speech-to-text "via browser API or provider adapter, supporting Persian": a
provider abstraction and an evaluation of Persian support; acceptance "dictation works in fa and en
where supported; graceful fallback"; adapter unit tests; security "audio not retained unless the
user consents; provider data processing reviewed".

Constraints: the owner has **not** chosen an AI or speech provider, and no secrets, payments or
external services are authorised. The web `Permissions-Policy` (ADR-0011) had `microphone=()`,
which blocks the microphone for every origin, our own included. Quick capture (ADR-0052) and the
journal editor (ADR-0051) are the two text fields that need dictation. No new dependency.

## Decision

### 1. A client-side provider abstraction with two adapters (`apps/web/lib/voice/dictation.ts`)

- `DictationProvider` — `kind`, `supported`, `reason`, `start(lang, handlers) → { stop, abort }`;
  handlers get `onStart`, `onInterim` (the current unfinished text), `onFinal` (each finished piece,
  once), `onError(code)` and exactly one `onEnd`.
- **`web-speech`**: wraps `SpeechRecognition` or the prefixed `webkitSpeechRecognition`, with
  `lang` = `fa-IR` for the `fa` UI and `en-US` otherwise, `interimResults = true`,
  `continuous = false` (one utterance — the browser stops by itself after a pause) and a 60-second
  safety stop. Handlers are detached when the session ends; late events are ignored. `abort()` ends
  at once and reports no error; an abort the user did not ask for is reported.
- **`unsupported`**: chosen when the API is missing or `isSecureContext` is false (browsers only
  give the microphone to HTTPS and localhost). The UI does not render the mic button at all, so
  typing works exactly as before.
- Errors map to codes the UI localises: `not-allowed` (also `service-not-allowed`), `no-speech`,
  `network`, `audio-capture`, `aborted`, `language-not-supported`, `unsupported`, `unknown`.

### 2. The mic button (`components/voice/dictation-button.tsx`)

- Placed under the quick-capture text box and under the journal body. A visible "Dictate" / "Stop"
  label with a mic / stop icon, `aria-pressed`, 44 px minimum, logical CSS only.
- Each final piece is **inserted at the field's cursor** (replacing a selection), separated from
  neighbouring text by one space, and the caret moves after it. The owner stores the new value like
  typed input (capture: state + the `sessionStorage` draft; journal: the normal autosave). The
  field's `maxlength` is respected.
- A `role="status"` `aria-live="polite"` line says "Listening…" (with a screen-reader hint to press
  Escape or Stop), then "Dictation stopped" or the localised error. Interim text is shown in a
  `dir="auto"` box, hidden from screen readers (it changes too fast to announce).
- A second press or **Escape** stops. Escape is caught on `window` in the capture phase while
  listening, so it stops dictation without closing the capture dialog. Unmounting (dialog closed,
  editor left) aborts at once.

### 3. Explicit opt-in: a one-time notice before the first `start()`

- The first press shows an inline notice: the browser turns speech into text; **this app never
  receives, uploads or keeps audio** — only the text is added and can be edited before saving; the
  browser's maker may process the audio on its own servers (Chrome sends it to Google); the browser
  will also ask for microphone access. Buttons "Start dictation" and "Not now", and a checkbox
  "Remember my choice on this device" (checked by default). Nothing is started before "Start".
- **Persistence: `localStorage` (`habit.voice.consent = v1`), not a server preference.** The notice
  is about this browser's speech service, which differs per device and browser; a server
  preference would carry consent to a browser whose vendor the user has not been told about, and
  would add an API and migration for no stored data. Without "remember" the agreement lasts until
  the page reloads. Clearing site data shows the notice again; the microphone permission itself
  stays under the browser's control.

### 4. Server-side seam only: `TranscriptionProvider` (`apps/api/src/modules/transcription`)

- A documented interface (`transcribe({ audio, mimeType, language }) → ok | disabled | failed`)
  with a `DisabledTranscriptionProvider` default. No Nest module, route, env var, queue job or
  network call; nothing calls it. A future adapter (e.g. hosted or self-hosted Whisper) is the
  owner's choice (ROADMAP decision #44) and needs its own ADR covering the provider's data
  processing, consent wording, retention (none by default: audio in memory only, never on disk, in
  the database, logs or job payloads) and the upload route with its rate limit.

### 5. `Permissions-Policy: microphone=(self)`

- The web header changes from `microphone=()` to `microphone=(self)`: our own pages may ask for the
  microphone; iframes and other origins still may not. Every other feature stays off. CSP is
  unchanged (speech recognition needs no `connect-src` from the page). Tested in the header unit
  test and in Playwright against `next start`.

### 6. Persian support (evaluation, no live claims)

- Recognition quality and availability depend on the browser's speech service, not on this app.
  From vendor documentation: Chrome (desktop and Android) and Chromium-based Edge expose
  `webkitSpeechRecognition` backed by Google's online service, whose language list includes Persian
  (`fa-IR`); Safari exposes `webkitSpeechRecognition` backed by Apple's service, with language
  coverage that varies by OS version and settings; Firefox does not enable the API by default; other
  browsers vary. Where the API exists but `fa-IR` is not served, the browser reports
  `language-not-supported` (localised message; typing still works). We did not test real speech in
  any browser: CI's Chromium has no speech service, so tests use a fake recogniser.
- **Transcripts are inserted unchanged except for trimming.** A Persian transcript may contain
  Persian (۰–۹) or ASCII digits and may write compound words with or without ZWNJ; we do not
  rewrite the user's text. Search already normalises both at index time (the journal search
  normaliser in `@habit/habit-engine`, ADR-0051: digits → ASCII, ZWNJ words indexed joined and as
  parts, Arabic ي/ك → Persian ی/ک), so dictated and typed spellings find each other.

## Alternatives considered

- **Pick a hosted provider now (Whisper API, Google Cloud Speech, Azure)** — better Persian coverage
  in every browser, but needs a key, billing and a data-processing review the owner has not
  authorised. Deferred to the owner (#44); the server seam keeps the door open.
- **Record audio with `MediaRecorder` and upload it** — would make our app process and possibly
  keep audio, the opposite of the issue's security note; only together with a chosen provider.
- **A server-side consent preference** — rejected for now (§3).
- **Disabled mic button with an explanation where unsupported** — a dead control on most phones'
  in-app browsers and Firefox; hiding it keeps the field uncluttered and typing is unchanged.
- **`continuous = true` dictation** — long sessions are where vendors stop or time out
  inconsistently; one utterance per press is predictable, and pressing again continues.
- **Normalising Persian digits/ZWNJ in the transcript** — changes the user's words; search already
  handles the variants.

## Consequences

- Dictation works where the browser provides recognition (fa and en), with no new dependency,
  secret, payment or service, and no audio passes through or stays in our systems.
- Chrome users' audio is processed by Google under Google's terms; the notice says so before the
  first use. This is the main privacy trade-off of the browser route.
- Persian quality is outside our control and cannot be verified in CI; real-device checks remain a
  manual task (Chrome desktop, Chrome Android, Safari iOS/macOS).
- A future provider plugs in behind `TranscriptionProvider` (server) or as a third
  `DictationProvider` (client) after an owner decision and a new ADR.
