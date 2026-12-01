'use client';

import { Button, cn } from '@habit/ui';
import { MicIcon, SquareIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { giveVoiceConsent, hasVoiceConsent } from '@/lib/voice/consent';
import {
  detectDictation,
  insertTranscript,
  speechLangFor,
  type DictationErrorCode,
  type DictationProvider,
  type DictationSession,
  type DictationWindow,
} from '@/lib/voice/dictation';

/**
 * The mic button for a text field (backlog P5-06, ADR-0054), used by the quick-capture dialog and
 * the journal editor. Not rendered at all where dictation is unsupported (no Web Speech API, or not
 * a secure context), so typing works exactly as before. The first press shows a one-time notice
 * about where the audio goes; recognition starts only after the user agrees. While listening a
 * second press or Escape stops; each finished phrase is inserted at the field's cursor.
 */

let cached: { win: Window; provider: DictationProvider } | null = null;
function clientProvider(): DictationProvider {
  if (cached?.win !== window) {
    cached = { win: window, provider: detectDictation(window as unknown as DictationWindow) };
  }
  return cached.provider;
}
/** Test helper: detect again (after a test changes `window.SpeechRecognition`). */
export function resetDictationDetection(): void {
  cached = null;
}
const noSubscribe = () => () => undefined;

function useDictationProvider(): DictationProvider | null {
  return useSyncExternalStore(noSubscribe, clientProvider, () => null);
}

type Phase = 'idle' | 'consent' | 'starting' | 'listening';
type Message = { kind: 'error'; code: DictationErrorCode } | { kind: 'stopped' } | null;

const ERROR_KEYS = {
  'not-allowed': 'errors.notAllowed',
  'no-speech': 'errors.noSpeech',
  network: 'errors.network',
  'audio-capture': 'errors.audioCapture',
  aborted: 'errors.aborted',
  'language-not-supported': 'errors.languageNotSupported',
  unsupported: 'errors.unsupported',
  unknown: 'errors.unknown',
} as const satisfies Record<DictationErrorCode, string>;

export type DictationTarget = HTMLTextAreaElement | HTMLInputElement;

export function DictationButton({
  target,
  onInsert,
  maxLength,
  className,
}: {
  /** The field the text goes into (read at insert time for its value and cursor). */
  target: () => DictationTarget | null;
  /** Called with the field's new value; the owner stores it like typed input. */
  onInsert: (value: string) => void;
  maxLength?: number;
  className?: string;
}) {
  const provider = useDictationProvider();
  if (!provider?.supported) return null;
  return (
    <DictationControl
      provider={provider}
      target={target}
      onInsert={onInsert}
      maxLength={maxLength}
      className={className}
    />
  );
}

function DictationControl({
  provider,
  target,
  onInsert,
  maxLength,
  className,
}: {
  provider: DictationProvider;
  target: () => DictationTarget | null;
  onInsert: (value: string) => void;
  maxLength?: number;
  className?: string;
}) {
  const t = useTranslations('voice');
  const locale = useLocale();
  const ids = useId();
  const [phase, setPhase] = useState<Phase>('idle');
  const [interim, setInterim] = useState('');
  const [message, setMessage] = useState<Message>(null);
  const [remember, setRemember] = useState(true);
  const session = useRef<DictationSession | null>(null);
  const failed = useRef(false);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const latest = useRef({ target, onInsert, maxLength });
  useEffect(() => {
    latest.current = { target, onInsert, maxLength };
  });

  const active = phase === 'starting' || phase === 'listening';

  const insert = (text: string) => {
    const { target: getField, onInsert: store, maxLength: max } = latest.current;
    const field = getField();
    if (!field) return;
    const value = field.value;
    const result = insertTranscript(
      value,
      field.selectionStart ?? value.length,
      field.selectionEnd ?? value.length,
      text,
      max,
    );
    if (result.value === value) return;
    store(result.value);
    // After the owner re-renders the field with the new value, put the caret after the text.
    setTimeout(() => {
      if (field.isConnected) field.setSelectionRange(result.caret, result.caret);
    }, 0);
  };

  const begin = () => {
    failed.current = false;
    setMessage(null);
    setInterim('');
    setPhase('starting');
    session.current = provider.start(speechLangFor(locale), {
      onStart: () => setPhase('listening'),
      onInterim: setInterim,
      onFinal: insert,
      onError: (code) => {
        failed.current = true;
        setMessage({ kind: 'error', code });
      },
      onEnd: () => {
        session.current = null;
        setInterim('');
        setPhase('idle');
        if (!failed.current) setMessage({ kind: 'stopped' });
      },
    });
  };

  const stop = () => session.current?.stop();

  const onPress = () => {
    if (active) {
      stop();
      return;
    }
    if (phase === 'consent') return;
    if (hasVoiceConsent()) begin();
    else setPhase('consent');
  };

  // Escape stops listening without closing the dialog around the field (window capture runs
  // before the dialog's own document listener).
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      session.current?.stop();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active]);

  useEffect(() => {
    if (phase === 'consent') acceptRef.current?.focus();
  }, [phase]);

  // Leaving (dialog closed, editor left) drops the microphone at once.
  useEffect(
    () => () => {
      session.current?.abort();
      session.current = null;
    },
    [],
  );

  const status = active
    ? t('listening')
    : message?.kind === 'error'
      ? t(ERROR_KEYS[message.code])
      : message?.kind === 'stopped'
        ? t('stopped')
        : '';

  return (
    <div className={cn('flex flex-col gap-2', className)} data-dictation="">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant={active ? 'primary' : 'outline'}
          className="min-h-11 min-w-11 gap-2"
          aria-pressed={active}
          aria-describedby={`${ids}-status`}
          aria-keyshortcuts={active ? 'Escape' : undefined}
          data-dictation-button=""
          data-dictation-state={phase}
          onClick={onPress}
        >
          {active ? (
            <SquareIcon aria-hidden="true" className="size-4" />
          ) : (
            <MicIcon aria-hidden="true" className="size-4" />
          )}
          {active ? t('stop') : t('start')}
        </Button>
        <p
          id={`${ids}-status`}
          role="status"
          aria-live="polite"
          data-dictation-status={message?.kind === 'error' ? message.code : active ? phase : ''}
          className={cn(
            'text-sm',
            message?.kind === 'error' && !active ? 'text-danger' : 'text-text-secondary',
          )}
        >
          {status}
          {active ? <span className="sr-only"> {t('stopHint')}</span> : null}
        </p>
      </div>
      {active && interim !== '' ? (
        <p
          dir="auto"
          aria-hidden="true"
          data-dictation-interim=""
          className="rounded-md bg-surface-secondary px-3 py-2 text-sm text-text-secondary italic"
        >
          {interim}
        </p>
      ) : null}
      {phase === 'consent' ? (
        <section
          aria-labelledby={`${ids}-consent-title`}
          aria-describedby={`${ids}-consent-body`}
          data-dictation-consent=""
          className="flex flex-col gap-3 rounded-md border border-border-strong bg-surface-secondary p-3"
        >
          <h3 id={`${ids}-consent-title`} className="text-sm font-semibold text-text-primary">
            {t('consent.title')}
          </h3>
          <div id={`${ids}-consent-body`} className="flex flex-col gap-2 text-sm text-text-primary">
            <p>{t('consent.body')}</p>
            <p>{t('consent.vendor')}</p>
          </div>
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-3 text-sm text-text-primary">
            <input
              type="checkbox"
              className="size-5 accent-accent"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
              data-dictation-remember=""
            />
            {t('consent.remember')}
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              ref={acceptRef}
              type="button"
              className="min-h-11"
              data-dictation-accept=""
              onClick={() => {
                giveVoiceConsent(remember);
                begin();
              }}
            >
              {t('consent.accept')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              data-dictation-decline=""
              onClick={() => setPhase('idle')}
            >
              {t('consent.decline')}
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
