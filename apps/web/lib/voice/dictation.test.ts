import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUnsupportedProvider,
  createWebSpeechProvider,
  detectDictation,
  insertTranscript,
  mapSpeechError,
  speechLangFor,
  type DictationHandlers,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
} from './dictation';

// Backlog P5-06 (ADR-0054): the dictation adapters, driven by a fake SpeechRecognition.

class FakeRecognition implements SpeechRecognitionLike {
  static instances: FakeRecognition[] = [];
  lang = '';
  continuous = true;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  stopped = 0;
  aborted = 0;
  constructor() {
    FakeRecognition.instances.push(this);
  }
  start() {
    this.started++;
    this.onstart?.();
  }
  stop() {
    this.stopped++;
    this.onend?.();
  }
  abort() {
    this.aborted++;
    this.onerror?.({ error: 'aborted' });
  }
  /** Emits a result event: each item is [transcript, isFinal]. */
  emit(resultIndex: number, items: Array<[string, boolean]>) {
    const results = items.map(([transcript, isFinal]) =>
      Object.assign([{ transcript }], { isFinal }),
    );
    this.onresult?.({ resultIndex, results });
  }
}

function handlers() {
  const calls: string[] = [];
  const h: DictationHandlers = {
    onStart: () => calls.push('start'),
    onInterim: (text) => calls.push(`interim:${text}`),
    onFinal: (text) => calls.push(`final:${text}`),
    onError: (code) => calls.push(`error:${code}`),
    onEnd: () => calls.push('end'),
  };
  return { h, calls };
}

beforeEach(() => {
  FakeRecognition.instances = [];
});
afterEach(() => vi.useRealTimers());

describe('detectDictation', () => {
  it('uses SpeechRecognition, or the webkit-prefixed one', () => {
    expect(
      detectDictation({ isSecureContext: true, SpeechRecognition: FakeRecognition }),
    ).toMatchObject({
      kind: 'web-speech',
      supported: true,
      reason: null,
    });
    expect(
      detectDictation({ isSecureContext: true, webkitSpeechRecognition: FakeRecognition }).kind,
    ).toBe('web-speech');
  });

  it('falls back to unsupported without the API, outside a secure context, or without window', () => {
    expect(detectDictation({ isSecureContext: true })).toMatchObject({
      kind: 'unsupported',
      supported: false,
      reason: 'no-api',
    });
    expect(detectDictation({ isSecureContext: true, SpeechRecognition: 'nope' }).reason).toBe(
      'no-api',
    );
    expect(
      detectDictation({ isSecureContext: false, SpeechRecognition: FakeRecognition }),
    ).toMatchObject({ supported: false, reason: 'insecure-context' });
    expect(detectDictation(undefined).reason).toBe('no-api');
  });
});

describe('speechLangFor', () => {
  it('maps the UI locale to a recognition language', () => {
    expect(speechLangFor('fa')).toBe('fa-IR');
    expect(speechLangFor('fa-IR')).toBe('fa-IR');
    expect(speechLangFor('en')).toBe('en-US');
    expect(speechLangFor('de')).toBe('en-US');
  });
});

describe('mapSpeechError', () => {
  it('maps every Web Speech error to a code the UI localises', () => {
    expect(mapSpeechError('not-allowed')).toBe('not-allowed');
    expect(mapSpeechError('service-not-allowed')).toBe('not-allowed');
    expect(mapSpeechError('no-speech')).toBe('no-speech');
    expect(mapSpeechError('network')).toBe('network');
    expect(mapSpeechError('audio-capture')).toBe('audio-capture');
    expect(mapSpeechError('aborted')).toBe('aborted');
    expect(mapSpeechError('language-not-supported')).toBe('language-not-supported');
    expect(mapSpeechError('bad-grammar')).toBe('unknown');
    expect(mapSpeechError('')).toBe('unknown');
  });
});

describe('web-speech adapter', () => {
  it('configures one utterance with interim results in the given language', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('fa-IR', h);
    const rec = FakeRecognition.instances[0]!;
    expect(rec).toMatchObject({
      lang: 'fa-IR',
      continuous: false,
      interimResults: true,
      maxAlternatives: 1,
      started: 1,
    });
    expect(calls).toEqual(['start']);
  });

  it('assembles interim text and delivers each final result once', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('en-US', h);
    const rec = FakeRecognition.instances[0]!;
    rec.emit(0, [['buy', false]]);
    rec.emit(0, [['buy milk', false]]);
    rec.emit(0, [
      ['buy milk', true],
      [' and', false],
    ]);
    // A later event repeating the final result must not insert it twice.
    rec.emit(0, [
      ['buy milk', true],
      [' and bread', true],
    ]);
    rec.stop();
    expect(calls).toEqual([
      'start',
      'interim:buy',
      'interim:buy milk',
      'final:buy milk',
      'interim: and',
      'final: and bread',
      'interim:',
      'end',
    ]);
  });

  it('keeps Persian text exactly as recognised', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('fa-IR', h);
    FakeRecognition.instances[0]!.emit(0, [['می‌خواهم ۳ کتاب بخوانم', true]]);
    expect(calls).toContain('final:می‌خواهم ۳ کتاب بخوانم');
  });

  it('reports errors with mapped codes, then ends once', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('en-US', h);
    const rec = FakeRecognition.instances[0]!;
    rec.onerror?.({ error: 'not-allowed' });
    rec.onend?.();
    rec.onend?.();
    expect(calls).toEqual(['start', 'error:not-allowed', 'end']);
  });

  it('stop keeps listening until the browser ends; abort ends at once without an error', () => {
    const a = handlers();
    const session = createWebSpeechProvider(FakeRecognition).start('en-US', a.h);
    session.stop();
    expect(FakeRecognition.instances[0]!.stopped).toBe(1);
    expect(a.calls).toEqual(['start', 'end']);
    session.stop();
    session.abort();
    expect(FakeRecognition.instances[0]!.stopped).toBe(1);
    expect(FakeRecognition.instances[0]!.aborted).toBe(0);

    const b = handlers();
    const second = createWebSpeechProvider(FakeRecognition).start('en-US', b.h);
    second.abort();
    expect(FakeRecognition.instances[1]!.aborted).toBe(1);
    expect(b.calls).toEqual(['start', 'end']);
  });

  it('reports an abort it did not ask for (e.g. another page took the microphone)', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('en-US', h);
    const rec = FakeRecognition.instances[0]!;
    rec.onerror?.({ error: 'aborted' });
    rec.onend?.();
    expect(calls).toEqual(['start', 'error:aborted', 'end']);
  });

  it('cleans up: handlers detached after the end, late events ignored', () => {
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition).start('en-US', h);
    const rec = FakeRecognition.instances[0]!;
    rec.stop();
    expect(rec.onresult).toBeNull();
    expect(rec.onerror).toBeNull();
    expect(rec.onend).toBeNull();
    expect(rec.onstart).toBeNull();
    expect(calls).toEqual(['start', 'end']);
  });

  it('stops by itself after the maximum duration', () => {
    vi.useFakeTimers();
    const { h, calls } = handlers();
    createWebSpeechProvider(FakeRecognition, { maxMs: 1000 }).start('en-US', h);
    vi.advanceTimersByTime(999);
    expect(calls).toEqual(['start']);
    vi.advanceTimersByTime(1);
    expect(FakeRecognition.instances[0]!.stopped).toBe(1);
    expect(calls).toEqual(['start', 'end']);
  });

  it('reports unknown and ends when start throws', () => {
    class Throwing extends FakeRecognition {
      override start() {
        throw new Error('InvalidStateError');
      }
    }
    const { h, calls } = handlers();
    createWebSpeechProvider(Throwing).start('en-US', h);
    expect(calls).toEqual(['error:unknown', 'end']);
  });
});

describe('unsupported adapter', () => {
  it('ends at once with an unsupported error', () => {
    const { h, calls } = handlers();
    const provider = createUnsupportedProvider('insecure-context');
    expect(provider).toMatchObject({ supported: false, reason: 'insecure-context' });
    const session = provider.start('en-US', h);
    session.stop();
    session.abort();
    expect(calls).toEqual(['error:unsupported', 'end']);
  });
});

describe('insertTranscript', () => {
  it('inserts at the cursor with a space on each side only where needed', () => {
    expect(insertTranscript('', 0, 0, ' hello ')).toEqual({ value: 'hello', caret: 5 });
    expect(insertTranscript('buy', 3, 3, 'milk')).toEqual({ value: 'buy milk', caret: 8 });
    expect(insertTranscript('buy ', 4, 4, 'milk')).toEqual({ value: 'buy milk', caret: 8 });
    expect(insertTranscript('buy bread', 3, 3, 'milk and')).toEqual({
      value: 'buy milk and bread',
      caret: 12,
    });
    expect(insertTranscript('buy\n', 4, 4, 'milk')).toEqual({ value: 'buy\nmilk', caret: 8 });
  });

  it('replaces a selection and clamps out-of-range positions', () => {
    expect(insertTranscript('buy XX now', 4, 6, 'milk')).toEqual({
      value: 'buy milk now',
      caret: 8,
    });
    expect(insertTranscript('abc', 10, 20, 'd')).toEqual({ value: 'abc d', caret: 5 });
  });

  it('only trims: Persian digits and ZWNJ stay as recognised', () => {
    const fa = 'می‌روم ۲ بار';
    expect(insertTranscript('امروز', 5, 5, ` ${fa}\n`).value).toBe(`امروز ${fa}`);
  });

  it('ignores blank transcripts and respects maxLength without splitting a surrogate pair', () => {
    expect(insertTranscript('abc', 3, 3, '   ')).toEqual({ value: 'abc', caret: 3 });
    expect(insertTranscript('abc', 3, 3, 'defgh', 7)).toEqual({ value: 'abc def', caret: 7 });
    expect(insertTranscript('abcdef', 6, 6, 'x', 7)).toEqual({ value: 'abcdef', caret: 6 });
    expect(insertTranscript('ab', 2, 2, 'c😀', 5)).toEqual({ value: 'ab c', caret: 4 });
  });
});
