// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { VOICE_CONSENT_KEY, resetVoiceConsentForTests } from '@/lib/voice/consent';
import type { SpeechRecognitionEventLike } from '@/lib/voice/dictation';
import { DictationButton, resetDictationDetection } from './dictation-button';

// Backlog P5-06 (ADR-0054): the mic button — hidden where unsupported, the one-time notice before
// the first start, insertion at the cursor, listening state, Escape, localised errors.

class FakeRecognition {
  static last: FakeRecognition | null = null;
  lang = '';
  continuous = true;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  constructor() {
    FakeRecognition.last = this;
  }
  start() {
    this.started++;
    this.onstart?.();
  }
  stop() {
    this.onend?.();
  }
  abort() {
    this.onerror?.({ error: 'aborted' });
    this.onend?.();
  }
  say(text: string, isFinal = true) {
    act(() => {
      this.onresult?.({
        resultIndex: 0,
        results: [Object.assign([{ transcript: text }], { isFinal })],
      });
    });
  }
}

type SpeechWindow = { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
const win = window as unknown as SpeechWindow;

function setSecure(value: boolean) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value });
}

beforeEach(() => {
  FakeRecognition.last = null;
  win.SpeechRecognition = FakeRecognition;
  setSecure(true);
  window.localStorage.clear();
  resetVoiceConsentForTests();
  resetDictationDetection();
});
afterEach(() => {
  cleanup();
  delete win.SpeechRecognition;
  delete win.webkitSpeechRecognition;
});

function Field({ initial = '' }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <textarea
        id="field"
        aria-label="Note"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <DictationButton
        target={() => document.getElementById('field') as HTMLTextAreaElement | null}
        maxLength={100}
        onInsert={setValue}
      />
    </>
  );
}

function renderField(locale: Locale = 'en', initial = '') {
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <Field initial={initial} />
      </UiProvider>
    </NextIntlClientProvider>,
  );
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
}

const en = messages.en.voice;
const fa = messages.fa.voice;

describe('DictationButton', () => {
  it('is not shown without the Web Speech API, and typing still works', async () => {
    delete win.SpeechRecognition;
    const box = renderField();
    expect(screen.queryByRole('button', { name: en.start })).toBeNull();
    await userEvent.setup().type(box, 'typed');
    expect(box.value).toBe('typed');
  });

  it('is not shown outside a secure context', () => {
    setSecure(false);
    renderField();
    expect(screen.queryByRole('button', { name: en.start })).toBeNull();
  });

  it('uses the prefixed webkitSpeechRecognition', () => {
    delete win.SpeechRecognition;
    win.webkitSpeechRecognition = FakeRecognition;
    renderField();
    expect(screen.getByRole('button', { name: en.start })).toBeTruthy();
  });

  it('shows the notice first and starts only after the user agrees; "Not now" starts nothing', async () => {
    const user = userEvent.setup();
    renderField();
    await user.click(screen.getByRole('button', { name: en.start }));
    const notice = screen.getByRole('region', { name: en.consent.title });
    expect(notice.textContent).toContain(en.consent.vendor);
    expect(FakeRecognition.last).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en.consent.accept }));
    await user.click(screen.getByRole('button', { name: en.consent.decline }));
    expect(screen.queryByRole('region', { name: en.consent.title })).toBeNull();
    expect(FakeRecognition.last).toBeNull();
    expect(window.localStorage.getItem(VOICE_CONSENT_KEY)).toBeNull();

    await user.click(screen.getByRole('button', { name: en.start }));
    await user.click(screen.getByRole('button', { name: en.consent.accept }));
    expect(FakeRecognition.last?.started).toBe(1);
    expect(FakeRecognition.last?.lang).toBe('en-US');
    expect(window.localStorage.getItem(VOICE_CONSENT_KEY)).toBe('v1');
  });

  it('does not remember the choice when the box is cleared (asks again after reload)', async () => {
    const user = userEvent.setup();
    renderField();
    await user.click(screen.getByRole('button', { name: en.start }));
    await user.click(screen.getByRole('checkbox', { name: en.consent.remember }));
    await user.click(screen.getByRole('button', { name: en.consent.accept }));
    expect(FakeRecognition.last?.started).toBe(1);
    expect(window.localStorage.getItem(VOICE_CONSENT_KEY)).toBeNull();
    resetVoiceConsentForTests();
    act(() => FakeRecognition.last!.stop());
    await user.click(screen.getByRole('button', { name: en.start }));
    expect(screen.getByRole('region', { name: en.consent.title })).toBeTruthy();
  });

  it('skips the notice once remembered, announces listening, inserts at the cursor', async () => {
    window.localStorage.setItem(VOICE_CONSENT_KEY, 'v1');
    const user = userEvent.setup();
    const box = renderField('en', 'buy bread');
    box.setSelectionRange(3, 3);
    await user.click(screen.getByRole('button', { name: en.start }));
    expect(screen.queryByRole('region', { name: en.consent.title })).toBeNull();
    const stop = screen.getByRole('button', { name: en.stop });
    expect(stop.getAttribute('aria-pressed')).toBe('true');
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toContain(en.listening);

    FakeRecognition.last!.say('milk and', false);
    expect(document.querySelector('[data-dictation-interim]')?.textContent).toBe('milk and');
    expect(box.value).toBe('buy bread');
    FakeRecognition.last!.say('milk and');
    expect(box.value).toBe('buy milk and bread');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(box.selectionStart).toBe('buy milk and'.length);

    await user.click(stop);
    expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getByRole('status').textContent).toBe(en.stopped);
  });

  it('stops on Escape without letting the key reach outer handlers', async () => {
    window.localStorage.setItem(VOICE_CONSENT_KEY, 'v1');
    const user = userEvent.setup();
    renderField();
    let outer = 0;
    const onOuter = () => outer++;
    document.addEventListener('keydown', onOuter, true);
    await user.click(screen.getByRole('button', { name: en.start }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    document.removeEventListener('keydown', onOuter, true);
    expect(outer).toBe(0);
    expect(screen.getByRole('button', { name: en.start })).toBeTruthy();
  });

  it.each([
    ['not-allowed', en.errors.notAllowed],
    ['service-not-allowed', en.errors.notAllowed],
    ['no-speech', en.errors.noSpeech],
    ['network', en.errors.network],
    ['audio-capture', en.errors.audioCapture],
    ['aborted', en.errors.aborted],
    ['something-new', en.errors.unknown],
  ])('maps the %s error to a localised message', async (error, text) => {
    window.localStorage.setItem(VOICE_CONSENT_KEY, 'v1');
    const user = userEvent.setup();
    renderField();
    await user.click(screen.getByRole('button', { name: en.start }));
    act(() => {
      FakeRecognition.last!.onerror?.({ error });
      FakeRecognition.last!.onend?.();
    });
    expect(screen.getByRole('status').textContent).toBe(text);
  });

  it('listens in Persian (fa-IR) with Persian labels and inserts the text unchanged', async () => {
    const user = userEvent.setup();
    const box = renderField('fa', 'امروز');
    box.setSelectionRange(5, 5);
    await user.click(screen.getByRole('button', { name: fa.start }));
    expect(screen.getByRole('region', { name: fa.consent.title })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: fa.consent.accept }));
    expect(FakeRecognition.last?.lang).toBe('fa-IR');
    FakeRecognition.last!.say('۳ صفحه کتاب خواندم‌ ');
    expect(box.value).toBe('امروز ۳ صفحه کتاب خواندم‌');
    expect(screen.getByRole('status').textContent).toContain(fa.listening);
  });

  it('drops the microphone when it unmounts', async () => {
    window.localStorage.setItem(VOICE_CONSENT_KEY, 'v1');
    const user = userEvent.setup();
    renderField();
    await user.click(screen.getByRole('button', { name: en.start }));
    const rec = FakeRecognition.last!;
    cleanup();
    expect(rec.onresult).toBeNull();
  });
});
