'use client';

import { Button } from '@habit/ui';
import { DownloadIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useSyncExternalStore } from 'react';
import { installState, isIos, isStandalone, pwaStore, type InstallState } from '@/lib/pwa/client';

const noopSubscribe = () => () => undefined;

/** Hidden on the server render: whether it can show depends on the browser. */
function useEnvironment(): { standalone: boolean; ios: boolean } | null {
  const standalone = useSyncExternalStore(
    noopSubscribe,
    () => isStandalone(window as unknown as Parameters<typeof isStandalone>[0]),
    () => null,
  );
  const ios = useSyncExternalStore(
    noopSubscribe,
    () => isIos(navigator),
    () => null,
  );
  return standalone === null || ios === null ? null : { standalone, ios };
}

/**
 * Settings → "Install the app" (backlog P8-01, ADR-0067): the browser's install dialog where it
 * offers one (`beforeinstallprompt`, captured by the shell's PwaProvider), Add-to-Home-Screen
 * steps on iPhone/iPad (no prompt there), a short pointer to the browser menu elsewhere. Not shown
 * when the app already runs installed (standalone) or was installed from this page.
 */
export function InstallAppCard() {
  const t = useTranslations('pwa.install');
  const env = useEnvironment();
  const snapshot = useSyncExternalStore(
    pwaStore.subscribe,
    pwaStore.getSnapshot,
    pwaStore.getSnapshot,
  );
  const state: InstallState = env
    ? installState({
        standalone: env.standalone,
        installed: snapshot.installed,
        promptAvailable: snapshot.prompt !== null,
        accepted: snapshot.accepted,
        ios: env.ios,
      })
    : 'hidden';
  if (state === 'hidden') return null;

  return (
    <section
      aria-labelledby="install-app-title"
      data-install-app={state}
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
    >
      <div className="flex items-start gap-4">
        <DownloadIcon aria-hidden="true" className="mt-0.5 size-6 shrink-0 text-text-secondary" />
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="install-app-title" className="font-medium text-text-primary">
            {state === 'ios' ? t('iosTitle') : t('title')}
          </h2>
          <p className="text-sm text-text-secondary">{t('summary')}</p>
          {state === 'ios' ? <p className="text-sm text-text-primary">{t('iosSteps')}</p> : null}
          {state === 'unavailable' ? (
            <p className="text-sm text-text-secondary">{t('unavailable')}</p>
          ) : null}
          {state === 'accepted' ? (
            <p role="status" className="text-sm text-text-primary">
              {t('accepted')}
            </p>
          ) : null}
        </div>
      </div>
      {state === 'prompt' ? (
        <Button
          type="button"
          size="lg"
          className="self-start"
          onClick={() => void pwaStore.promptInstall()}
        >
          <DownloadIcon aria-hidden="true" />
          {t('button')}
        </Button>
      ) : null}
    </section>
  );
}
