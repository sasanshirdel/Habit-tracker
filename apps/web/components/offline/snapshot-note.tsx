'use client';

import { CloudOffIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

/**
 * "Offline — last updated …" above a screen drawn from the device's snapshot (backlog P8-02,
 * ADR-0068 §3), so nobody mistakes it for the server's current state.
 */
export function OfflineSnapshotNote({ savedAt }: { savedAt: number }) {
  const t = useTranslations('offlineSync');
  const format = useFormatter();
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-md border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
      data-offline-snapshot=""
    >
      <CloudOffIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-text-secondary" />
      <span>
        {t('snapshotNote', {
          when: format.dateTime(new Date(savedAt), { dateStyle: 'medium', timeStyle: 'short' }),
        })}
      </span>
    </p>
  );
}
