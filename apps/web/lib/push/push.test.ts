import { describe, expect, it } from 'vitest';
import { pushViewState } from '@/components/notifications/push-settings';
import { base64UrlToBytes, pushSupport } from './client';

// Web Push in the browser (backlog P8-05, ADR-0071): support detection (incl. the iOS Home Screen
// rule), the key conversion and which state Settings shows.

const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const all = { hasServiceWorker: true, hasPushManager: true, hasNotification: true };
const media = (standalone: boolean) => () => ({ matches: standalone });

describe('pushSupport', () => {
  it('is supported where the APIs exist', () => {
    expect(
      pushSupport({ navigator: { userAgent: ANDROID }, matchMedia: media(false), ...all }),
    ).toBe('supported');
    expect(
      pushSupport({
        navigator: { userAgent: ANDROID },
        matchMedia: media(false),
        ...all,
        hasPushManager: false,
      }),
    ).toBe('unsupported');
  });

  it('asks iPhone / iPad users to install to the Home Screen first', () => {
    expect(
      pushSupport({ navigator: { userAgent: IPHONE }, matchMedia: media(false), ...all }),
    ).toBe('ios-install');
    expect(
      pushSupport({
        navigator: { userAgent: IPHONE, standalone: true },
        matchMedia: media(true),
        ...all,
      }),
    ).toBe('supported');
  });
});

describe('base64UrlToBytes', () => {
  it('decodes unpadded base64url', () => {
    expect([...base64UrlToBytes('AQID-_8')]).toEqual([1, 2, 3, 251, 255]);
  });
});

describe('pushViewState', () => {
  const base = {
    serverAvailable: true,
    support: 'supported' as const,
    permission: 'default' as const,
    thisDeviceOn: false,
  };
  it.each([
    [{ ...base, serverAvailable: undefined }, 'loading'],
    [{ ...base, support: null }, 'loading'],
    [{ ...base, serverAvailable: false }, 'unavailable'],
    [{ ...base, support: 'ios-install' as const }, 'ios-install'],
    [{ ...base, support: 'unsupported' as const }, 'unsupported'],
    [{ ...base, permission: 'denied' as const }, 'denied'],
    [{ ...base, permission: 'granted' as const, thisDeviceOn: true }, 'enabled'],
    [{ ...base, permission: 'granted' as const }, 'available'],
    [{ ...base, thisDeviceOn: true }, 'available'],
  ])('%o → %s', (input, state) => {
    expect(pushViewState(input)).toBe(state);
  });
});
