'use client';

import { Button, toast } from '@habit/ui';
import { HardDriveIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { offlineSync, useOfflineState } from '@/lib/offline/client';

/**
 * Settings → "Offline data" (backlog P8-02, ADR-0068): what this device keeps for offline use,
 * and a button that deletes it now (sign-out deletes it too). Says how many unsynced changes
 * would be lost. Hidden until the offline layer is attached to the signed-in user.
 */
export function ClearOfflineDataCard() {
  const t = useTranslations('offlineSync.clear');
  const { userId, pending, failed } = useOfflineState();
  const [busy, setBusy] = useState(false);
  if (!userId) return null;
  const unsynced = pending + failed.length;

  async function clear() {
    setBusy(true);
    try {
      await offlineSync.clearData();
      toast({ title: t('done'), variant: 'success' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="offline-data-title"
      data-offline-data=""
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
    >
      <div className="flex items-start gap-4">
        <HardDriveIcon aria-hidden="true" className="mt-0.5 size-6 shrink-0 text-text-secondary" />
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="offline-data-title" className="font-medium text-text-primary">
            {t('title')}
          </h2>
          <p className="text-sm text-text-secondary">{t('summary')}</p>
          {unsynced > 0 ? (
            <p className="text-sm text-text-primary">{t('warning', { count: unsynced })}</p>
          ) : null}
        </div>
      </div>
      <Button
        type="button"
        size="lg"
        variant="outline"
        className="self-start"
        disabled={busy}
        onClick={() => void clear()}
        data-clear-offline-data=""
      >
        {t('button')}
      </Button>
    </section>
  );
}
