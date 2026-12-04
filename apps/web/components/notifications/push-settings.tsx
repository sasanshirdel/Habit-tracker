'use client';

import type { ClientDescription, PushDevice } from '@habit/shared-types';
import { Alert, Button, Skeleton, toast } from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import { useState, useSyncExternalStore } from 'react';
import { useDateDisplay } from '@/lib/account/preferences';
import {
  PushSetupError,
  detectPushSupport,
  notificationPermission,
  type PushPermission,
  type PushSupport,
} from '@/lib/push/client';
import {
  useEnablePush,
  usePushDevices,
  usePushPublicKey,
  useRemovePushDevice,
} from '@/lib/push/queries';

const noSubscribe = () => () => undefined;

/** Client-only values without a hydration mismatch: `null` on the server and the first render. */
function useBrowserValue<T>(read: () => T): T | null {
  return useSyncExternalStore(noSubscribe, read, () => null);
}

/** First-strong isolates keep Latin product names in one piece inside Persian text. */
const isolate = (text: string) => `\u2068${text}\u2069`;

function useClientLabel() {
  const t = useTranslations('settings.security');
  return (client: ClientDescription) =>
    t('client', {
      browser: isolate(t(`browsers.${client.browser}`)),
      os: isolate(t(`oses.${client.os}`)),
    });
}

export type PushViewState =
  'loading' | 'unavailable' | 'ios-install' | 'unsupported' | 'denied' | 'enabled' | 'available';

/** What the push section shows (pure, unit-tested). */
export function pushViewState(input: {
  serverAvailable: boolean | undefined;
  support: PushSupport | null;
  permission: PushPermission | null;
  thisDeviceOn: boolean;
}): PushViewState {
  if (input.serverAvailable === undefined || input.support === null) return 'loading';
  if (!input.serverAvailable) return 'unavailable';
  if (input.support !== 'supported') return input.support;
  if (input.permission === 'denied') return 'denied';
  return input.thisDeviceOn && input.permission === 'granted' ? 'enabled' : 'available';
}

/**
 * Settings → Notifications → Push (backlog P8-05, ADR-0071): turns push on for this browser (asking
 * for permission only when the button is pressed), explains why it cannot (server without keys,
 * unsupported browser, iPhone/iPad outside the Home Screen app, permission blocked) and lists the
 * devices that receive push, each removable.
 */
export function PushSettings() {
  const t = useTranslations('settings.notifications.push');
  const key = usePushPublicKey();
  const support = useBrowserValue(detectPushSupport);
  const browserPermission = useBrowserValue(notificationPermission);
  const [permission, setPermission] = useState<PushPermission | null>(null);
  const serverAvailable = key.data?.available;
  const devices = usePushDevices(serverAvailable === true);
  const enable = useEnablePush();
  const thisDeviceOn = devices.data?.data.some((d) => d.current && !d.disabled) ?? false;
  const state = pushViewState({
    serverAvailable: key.isError ? false : serverAvailable,
    support,
    permission: permission ?? browserPermission,
    thisDeviceOn,
  });

  async function onEnable() {
    if (!key.data?.publicKey || enable.isPending) return;
    try {
      await enable.mutateAsync(key.data.publicKey);
      setPermission('granted');
      toast({ title: t('enabledToast'), variant: 'success' });
    } catch (error) {
      const reason = error instanceof PushSetupError ? error.reason : 'failed';
      if (reason === 'denied') setPermission('denied');
      toast({
        title:
          reason === 'dismissed'
            ? t('dismissed')
            : reason === 'no-worker'
              ? t('noWorker')
              : reason === 'denied'
                ? t('denied')
                : t('failed'),
        variant: 'error',
      });
    }
  }

  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby="push-settings-title"
      data-push-settings=""
      data-push-state={state}
    >
      <div className="flex flex-col gap-1">
        <h2 id="push-settings-title" className="text-lg font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      {state === 'loading' ? <Skeleton className="h-11 w-full max-w-sm" /> : null}
      {state === 'unavailable' ? <Alert tone="info">{t('unavailable')}</Alert> : null}
      {state === 'unsupported' ? <Alert tone="info">{t('unsupported')}</Alert> : null}
      {state === 'ios-install' ? <Alert tone="info">{t('ios')}</Alert> : null}
      {state === 'denied' ? <Alert tone="danger">{t('denied')}</Alert> : null}
      {state === 'enabled' ? (
        <Alert tone="success" data-push-enabled="">
          {t('enabled')}
        </Alert>
      ) : null}
      {state === 'available' ? (
        <Button
          type="button"
          className="min-h-11 self-start"
          disabled={enable.isPending}
          onClick={() => void onEnable()}
          data-push-enable=""
        >
          {enable.isPending ? t('enabling') : t('enable')}
        </Button>
      ) : null}
      {serverAvailable ? <DeviceList devices={devices.data?.data} /> : null}
    </section>
  );
}

function DeviceList({ devices }: { devices: PushDevice[] | undefined }) {
  const t = useTranslations('settings.notifications.push');
  if (!devices) return null;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-base font-medium text-text-primary">{t('devicesTitle')}</h3>
      {devices.length === 0 ? (
        <p className="text-sm text-text-secondary" data-push-devices-empty="">
          {t('devicesEmpty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-push-devices="">
          {devices.map((device) => (
            <DeviceRow key={device.id} device={device} />
          ))}
        </ul>
      )}
    </div>
  );
}

function DeviceRow({ device }: { device: PushDevice }) {
  const t = useTranslations('settings.notifications.push');
  const tSecurity = useTranslations('settings.security');
  const format = useFormatter();
  const display = useDateDisplay();
  const label = useClientLabel()(device.client);
  const remove = useRemovePushDevice();

  async function onRemove() {
    try {
      await remove.mutateAsync({ id: device.id, current: device.current });
      toast({ title: t('removed'), variant: 'success' });
    } catch {
      toast({ title: t('removeFailed'), variant: 'error' });
    }
  }

  return (
    <li
      className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3"
      data-push-device={device.id}
      data-current={device.current ? '' : undefined}
    >
      <div className="flex min-w-0 grow basis-48 flex-col gap-1">
        <p className="flex flex-wrap items-center gap-2 font-medium text-text-primary">
          <span>{label}</span>
          <span className="text-sm font-normal text-text-secondary">
            ({tSecurity(`devices.${device.client.device}`)})
          </span>
          {device.current ? (
            <span className="rounded-full bg-accent px-2 py-0.5 text-xs font-medium text-accent-foreground">
              {t('thisDevice')}
            </span>
          ) : null}
        </p>
        <p className="text-sm text-text-secondary">
          {t('added', {
            when: format.dateTime(new Date(device.createdAt), { dateStyle: 'medium', ...display }),
          })}
        </p>
        {device.disabled ? <p className="text-sm text-danger">{t('disabled')}</p> : null}
      </div>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 min-w-11"
        disabled={remove.isPending}
        onClick={() => void onRemove()}
        aria-label={t('removeLabel', { client: label })}
        data-push-remove=""
      >
        {t('remove')}
      </Button>
    </li>
  );
}
