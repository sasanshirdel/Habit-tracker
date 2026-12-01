import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisabledTranscriptionProvider, type TranscriptionProvider } from './index.js';

// P5-06 (ADR-0054): the disabled default transcribes nothing and never touches the network.

afterEach(() => vi.restoreAllMocks());

describe('DisabledTranscriptionProvider', () => {
  it('is off, answers disabled and makes no network call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider: TranscriptionProvider = new DisabledTranscriptionProvider();
    expect(provider.id).toBe('disabled');
    expect(provider.enabled).toBe(false);
    const audio = new Uint8Array([1, 2, 3]);
    await expect(
      provider.transcribe({ audio, mimeType: 'audio/webm', language: 'fa-IR' }),
    ).resolves.toEqual({ status: 'disabled' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Array.from(audio)).toEqual([1, 2, 3]);
  });
});
