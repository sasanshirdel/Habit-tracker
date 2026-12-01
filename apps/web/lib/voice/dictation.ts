/**
 * Voice-to-text dictation (backlog P5-06, ADR-0054): a small client-side provider abstraction.
 *
 * - `web-speech` wraps the browser's Web Speech API (`SpeechRecognition`, or the prefixed
 *   `webkitSpeechRecognition` in Chrome, Edge and Safari). The browser does the recognition: our
 *   app never receives, uploads or stores audio — only the recognised text reaches the page. The
 *   browser vendor may process the audio on its own servers (Chrome sends it to Google), which the
 *   one-time notice explains before the first start.
 * - `unsupported` is the graceful fallback where the API is missing or the page is not a secure
 *   context (browsers only allow the microphone on HTTPS or localhost): the mic button is not shown
 *   and typing works as before.
 *
 * No server provider is used; a future one (chosen by the owner, ROADMAP decision #44) would be a
 * third adapter behind the same interface.
 */

/** Error codes the UI turns into localised messages. */
export type DictationErrorCode =
  | 'not-allowed'
  | 'no-speech'
  | 'network'
  | 'audio-capture'
  | 'aborted'
  | 'language-not-supported'
  | 'unsupported'
  | 'unknown';

export interface DictationHandlers {
  /** Recognition really started (the microphone is open). */
  onStart?: () => void;
  /** The current not-yet-final text of the utterance (replaces the previous interim text). */
  onInterim: (text: string) => void;
  /** A finished piece of text, delivered once. */
  onFinal: (text: string) => void;
  onError: (code: DictationErrorCode) => void;
  /** Always called exactly once when the session is over (after an error too). */
  onEnd: () => void;
}

export interface DictationSession {
  /** Stop listening and keep what was heard (a final result may still arrive). */
  stop: () => void;
  /** Stop listening and drop what was not final yet; no error is reported. */
  abort: () => void;
}

export type DictationUnsupportedReason = 'no-api' | 'insecure-context';

export interface DictationProvider {
  readonly kind: 'web-speech' | 'unsupported';
  readonly supported: boolean;
  readonly reason: DictationUnsupportedReason | null;
  start: (lang: string, handlers: DictationHandlers) => DictationSession;
}

// The Web Speech API is not in TypeScript's DOM library, so the parts we use are typed here.
interface SpeechAlternativeLike {
  readonly transcript: string;
}
interface SpeechResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechAlternativeLike;
}
interface SpeechResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechResultLike;
}
export interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: SpeechResultListLike;
}
export interface SpeechRecognitionErrorEventLike {
  readonly error: string;
}
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}
export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

/** The bits of `window` the detection reads (a fake in tests). */
export interface DictationWindow {
  isSecureContext?: boolean;
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
}

/** A session ends by itself after this long even if the browser keeps listening. */
export const DICTATION_MAX_MS = 60_000;

/** The recognition language for a UI locale. */
export function speechLangFor(locale: string): string {
  return locale === 'fa' || locale.startsWith('fa-') ? 'fa-IR' : 'en-US';
}

/** Maps a Web Speech `error` value to our code. */
export function mapSpeechError(error: string): DictationErrorCode {
  switch (error) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'not-allowed';
    case 'no-speech':
    case 'network':
    case 'audio-capture':
    case 'aborted':
    case 'language-not-supported':
      return error;
    default:
      return 'unknown';
  }
}

export function createUnsupportedProvider(reason: DictationUnsupportedReason): DictationProvider {
  return {
    kind: 'unsupported',
    supported: false,
    reason,
    start: (_lang, handlers) => {
      handlers.onError('unsupported');
      handlers.onEnd();
      return { stop: () => undefined, abort: () => undefined };
    },
  };
}

export function createWebSpeechProvider(
  Recognition: SpeechRecognitionConstructor,
  options: { maxMs?: number } = {},
): DictationProvider {
  const maxMs = options.maxMs ?? DICTATION_MAX_MS;
  return {
    kind: 'web-speech',
    supported: true,
    reason: null,
    start: (lang, handlers) => {
      let recognition: SpeechRecognitionLike | null = null;
      let ended = false;
      let userAborted = false;
      let interim = '';
      const delivered = new Set<number>();
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (ended) return;
        ended = true;
        if (timer) clearTimeout(timer);
        timer = null;
        if (recognition) {
          recognition.onstart = null;
          recognition.onresult = null;
          recognition.onerror = null;
          recognition.onend = null;
        }
        recognition = null;
        if (interim !== '') handlers.onInterim('');
        interim = '';
        handlers.onEnd();
      };

      try {
        recognition = new Recognition();
        recognition.lang = lang;
        // One utterance: the browser stops by itself after a pause.
        recognition.continuous = false;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;
        recognition.onstart = () => handlers.onStart?.();
        recognition.onresult = (event) => {
          let nextInterim = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            const text = result?.[0]?.transcript ?? '';
            if (result?.isFinal) {
              if (!delivered.has(i)) {
                delivered.add(i);
                if (text.trim() !== '') handlers.onFinal(text);
              }
            } else {
              nextInterim += text;
            }
          }
          if (nextInterim !== interim) {
            interim = nextInterim;
            handlers.onInterim(interim);
          }
        };
        recognition.onerror = (event) => {
          const code = mapSpeechError(event.error);
          if (!(code === 'aborted' && userAborted)) handlers.onError(code);
        };
        recognition.onend = finish;
        recognition.start();
        timer = setTimeout(() => recognition?.stop(), maxMs);
      } catch {
        handlers.onError('unknown');
        finish();
      }

      return {
        stop: () => {
          if (!ended) recognition?.stop();
        },
        abort: () => {
          if (ended) return;
          userAborted = true;
          recognition?.abort();
          // Some engines never fire `end` after abort; finish here so the UI cannot get stuck.
          finish();
        },
      };
    },
  };
}

/** Picks the adapter for this browser. */
export function detectDictation(win: DictationWindow | undefined): DictationProvider {
  if (!win) return createUnsupportedProvider('no-api');
  if (win.isSecureContext === false) return createUnsupportedProvider('insecure-context');
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  if (typeof ctor !== 'function') return createUnsupportedProvider('no-api');
  return createWebSpeechProvider(ctor as SpeechRecognitionConstructor);
}

export interface InsertResult {
  value: string;
  /** Where the caret goes: right after the inserted text. */
  caret: number;
}

/**
 * Inserts a transcript at the selection (replacing selected text), separated from neighbouring
 * text by a space. Only trims the transcript — digits, ZWNJ and letters are kept as recognised.
 * Never grows the value past `maxLength` (UTF-16 units, like `<textarea maxlength>`), and never
 * cuts a surrogate pair.
 */
export function insertTranscript(
  value: string,
  start: number,
  end: number,
  transcript: string,
  maxLength = Number.POSITIVE_INFINITY,
): InsertResult {
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  const before = value.slice(0, from);
  const after = value.slice(to);
  let text = transcript.trim();
  if (text === '') return { value, caret: from };
  const lead = before !== '' && !/\s$/u.test(before) ? ' ' : '';
  const trail = after !== '' && !/^\s/u.test(after) ? ' ' : '';
  const room = maxLength - before.length - after.length - lead.length - trail.length;
  if (room <= 0) return { value, caret: from };
  if (text.length > room) {
    text = text.slice(0, room);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trimEnd();
    if (text === '') return { value, caret: from };
  }
  const inserted = lead + text;
  return { value: before + inserted + trail + after, caret: before.length + inserted.length };
}
