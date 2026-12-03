/**
 * Browser-side PWA helpers (backlog P8-01, ADR-0067): when to register the service worker, the
 * install prompt's state, and the small store the shell and Settings share. Pure functions take
 * their inputs as arguments so they are unit-tested without a browser.
 */

/** The service worker's URL: the version ties its caches to this build (ADR-0067). */
export function serviceWorkerUrl(version: string | undefined): string {
  const v = version && /^[A-Za-z0-9._-]{1,64}$/.test(version) ? version : 'dev';
  return `/sw.js?v=${v}`;
}

export type ServiceWorkerMode = 'register' | 'unregister';

/**
 * Production builds (`build` and `build:e2e`) register the worker. Development, and any build with
 * the kill switch `NEXT_PUBLIC_PWA_DISABLED=1`, unregister it instead (and delete its caches), so
 * a stale worker from an earlier build never lingers.
 */
export function serviceWorkerMode(env: {
  nodeEnv: string | undefined;
  disabled: string | undefined;
}): ServiceWorkerMode {
  if (env.nodeEnv !== 'production') return 'unregister';
  return env.disabled === '1' || env.disabled === 'true' ? 'unregister' : 'register';
}

/** The `beforeinstallprompt` event (Chromium only; not in the DOM typings). */
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

/** Already running as an installed app (any platform; `navigator.standalone` is iOS Safari's). */
export function isStandalone(win: {
  matchMedia: (query: string) => { matches: boolean };
  navigator: { standalone?: boolean };
}): boolean {
  return (
    win.matchMedia('(display-mode: standalone)').matches ||
    win.matchMedia('(display-mode: window-controls-overlay)').matches ||
    win.navigator.standalone === true
  );
}

/** iPhone, iPad and iPadOS (which reports itself as a Mac with touch): no install prompt there. */
export function isIos(nav: { userAgent: string; maxTouchPoints?: number }): boolean {
  if (/iPhone|iPad|iPod/.test(nav.userAgent)) return true;
  return /Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1;
}

export type InstallState = 'hidden' | 'prompt' | 'accepted' | 'ios' | 'unavailable';

/** What the Settings install entry shows. */
export function installState(input: {
  standalone: boolean;
  installed: boolean;
  promptAvailable: boolean;
  accepted: boolean;
  ios: boolean;
}): InstallState {
  if (input.standalone || input.installed) return 'hidden';
  if (input.accepted) return 'accepted';
  if (input.promptAvailable) return 'prompt';
  if (input.ios) return 'ios';
  return 'unavailable';
}

export interface PwaSnapshot {
  /** The deferred install prompt, while the browser offers one. */
  prompt: BeforeInstallPromptEvent | null;
  /** `appinstalled` fired in this page. */
  installed: boolean;
  /** The user accepted the prompt in this page. */
  accepted: boolean;
}

type Listener = () => void;

/** A tiny external store (for `useSyncExternalStore`): the shell captures, Settings reads. */
export function createPwaStore() {
  let snapshot: PwaSnapshot = { prompt: null, installed: false, accepted: false };
  const listeners = new Set<Listener>();
  const set = (next: Partial<PwaSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    capture(event: BeforeInstallPromptEvent) {
      // Keep the browser's mini-infobar away: the app offers install from Settings only.
      event.preventDefault();
      set({ prompt: event });
    },
    markInstalled() {
      set({ prompt: null, installed: true });
    },
    /** Shows the browser's install dialog; the prompt can be used once. */
    async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
      const event = snapshot.prompt;
      if (!event) return 'unavailable';
      set({ prompt: null });
      await event.prompt();
      const { outcome } = await event.userChoice;
      if (outcome === 'accepted') set({ accepted: true });
      return outcome;
    },
  };
}

export type PwaStore = ReturnType<typeof createPwaStore>;

/** The page's one store. */
export const pwaStore = createPwaStore();
