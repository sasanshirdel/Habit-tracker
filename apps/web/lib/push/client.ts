import { isIos, isStandalone } from '@/lib/pwa/client';

/**
 * Browser side of Web Push (backlog P8-05, ADR-0071). Permission is asked **only** from a click
 * (`subscribeThisDevice`), never on page load. Pure helpers take their inputs as arguments so they
 * are unit-tested without a browser.
 */

/**
 * - `supported`: Push API, notifications and a service worker are there.
 * - `ios-install`: iPhone / iPad in a browser tab — Web Push needs the app added to the Home
 *   Screen and opened from there (iOS 16.4+).
 * - `unsupported`: anything else without the APIs.
 */
export type PushSupport = 'supported' | 'ios-install' | 'unsupported';

export function pushSupport(win: {
  navigator: { userAgent: string; maxTouchPoints?: number; standalone?: boolean };
  matchMedia: (query: string) => { matches: boolean };
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
}): PushSupport {
  const ios = isIos(win.navigator);
  if (ios && !isStandalone(win)) return 'ios-install';
  if (win.hasServiceWorker && win.hasPushManager && win.hasNotification) return 'supported';
  return 'unsupported';
}

/** The current browser's support (client components only). */
export function detectPushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'unsupported';
  return pushSupport({
    navigator: window.navigator as Navigator & { standalone?: boolean },
    matchMedia: (q) => window.matchMedia(q),
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    hasNotification: 'Notification' in window,
  });
}

export type PushPermission = 'default' | 'granted' | 'denied';

export function notificationPermission(): PushPermission {
  if (typeof Notification === 'undefined') return 'denied';
  return Notification.permission;
}

/** base64url → bytes, for `applicationServerKey`. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export class PushSetupError extends Error {
  constructor(readonly reason: 'denied' | 'dismissed' | 'no-worker' | 'failed') {
    super(`Push setup failed: ${reason}`);
    this.name = 'PushSetupError';
  }
}

const READY_TIMEOUT_MS = 10_000;

async function readyRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (existing?.active) return existing;
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new PushSetupError('no-worker')), READY_TIMEOUT_MS),
    ),
  ]);
}

/** This browser's subscription, if any (null without a service worker). */
export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/**
 * Asks for notification permission (call from a click handler only) and subscribes this browser
 * with the server's VAPID key, replacing a subscription made with another key.
 */
export async function subscribeThisDevice(publicKey: string): Promise<PushSubscriptionJSON> {
  const permission = await Notification.requestPermission();
  if (permission === 'denied') throw new PushSetupError('denied');
  if (permission !== 'granted') throw new PushSetupError('dismissed');
  const registration = await readyRegistration();
  const key = base64UrlToBytes(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  try {
    subscription ??= await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
  } catch {
    throw new PushSetupError('failed');
  }
  return subscription.toJSON();
}
