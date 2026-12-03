'use client';

import { Button } from '@habit/ui';
import { WifiOffIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  pwaStore,
  serviceWorkerMode,
  serviceWorkerUrl,
  type BeforeInstallPromptEvent,
} from '@/lib/pwa/client';

/** Centred above the phone bottom bar (P1-11); near the bottom edge on wider screens. */
const STACK =
  'pointer-events-none fixed inset-x-4 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-md flex-col gap-2 md:bottom-4';
const BANNER =
  'pointer-events-auto flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface-elevated p-3 text-sm text-text-primary shadow-lg';

function subscribeOnline(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** Online on the server render: the banner only ever appears after hydration. */
function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

async function unregisterAll(): Promise<void> {
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((registration) => registration.unregister()));
  if ('caches' in window) {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('habit-')).map((n) => caches.delete(n)));
  }
}

/**
 * The PWA's page side (backlog P8-01, ADR-0067), mounted once in the locale layout:
 *
 * - registers `/sw.js` in production builds, or unregisters it (development, kill switch);
 * - captures `beforeinstallprompt` for the Settings install entry;
 * - an "update available" banner when a new worker waits: Reload hands over (`SKIP_WAITING`) and
 *   reloads once the new worker controls the page; Later keeps the page as it is. Never reloads
 *   on its own, so nothing is lost mid-edit;
 * - an offline banner while the browser is offline (no queueing: P8-02, #70).
 */
export function PwaProvider() {
  const t = useTranslations('pwa');
  const online = useOnline();
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const reloading = useRef(false);

  useEffect(() => {
    const onPrompt = (event: Event) => pwaStore.capture(event as BeforeInstallPromptEvent);
    const onInstalled = () => pwaStore.markInstalled();
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const mode = serviceWorkerMode({
      nodeEnv: process.env.NODE_ENV,
      disabled: process.env.NEXT_PUBLIC_PWA_DISABLED,
    });
    if (mode === 'unregister') {
      void unregisterAll().catch(() => undefined);
      return;
    }
    let cancelled = false;
    const container = navigator.serviceWorker;
    const onControllerChange = () => {
      // Only after the user chose Reload: the first install also changes the controller.
      if (reloading.current) window.location.reload();
    };
    container.addEventListener('controllerchange', onControllerChange);

    const track = (registration: ServiceWorkerRegistration) => {
      const offer = () => {
        // A waiting worker next to an active one is an update (the first install never waits).
        if (!cancelled && registration.waiting && registration.active) {
          setWaiting(registration.waiting);
        }
      };
      offer();
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        installing?.addEventListener('statechange', () => {
          if (installing.state === 'installed') offer();
        });
      });
    };

    container
      .register(serviceWorkerUrl(process.env.HABIT_SW_VERSION), { scope: '/' })
      .then(track)
      .catch(() => {
        // Not fatal: the app works without its worker (no offline page, no install).
      });
    return () => {
      cancelled = true;
      container.removeEventListener('controllerchange', onControllerChange);
    };
  }, []);

  const reload = () => {
    if (!waiting) return;
    reloading.current = true;
    waiting.postMessage({ type: 'SKIP_WAITING' });
  };

  if (!waiting && online) return null;
  return (
    <div className={STACK}>
      {waiting ? (
        <div role="status" aria-live="polite" data-pwa-update="" className={BANNER}>
          <p className="min-w-0 grow">{t('updateAvailable')}</p>
          <div className="flex gap-2">
            <Button type="button" size="lg" variant="ghost" onClick={() => setWaiting(null)}>
              {t('updateLater')}
            </Button>
            <Button type="button" size="lg" onClick={reload}>
              {t('updateReload')}
            </Button>
          </div>
        </div>
      ) : null}
      {online ? null : (
        <div role="status" aria-live="polite" data-pwa-offline="" className={BANNER}>
          <WifiOffIcon aria-hidden="true" className="size-5 shrink-0 text-text-secondary" />
          <p className="min-w-0 grow">{t('offlineBanner')}</p>
        </div>
      )}
    </div>
  );
}
