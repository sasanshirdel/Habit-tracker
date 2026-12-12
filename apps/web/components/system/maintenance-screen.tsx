'use client';

import type { MaintenanceStatus } from '@habit/shared-types';
import { Button, cn } from '@habit/ui';
import { RefreshCwIcon, WrenchIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { maintenanceNotice } from '@/lib/system/status';

/**
 * The maintenance screen (backlog P10-12, ADR-0091): replaces the app's pages while the API
 * answers 503 `MAINTENANCE`. Shows the operator's notice in the reader's language (falling back to
 * the other one, marked with its own `lang` / `dir`), the suggested wait, and "Try again". No user
 * data is lost: nothing was sent, and the offline queue keeps what was not.
 */
export function MaintenanceScreen({
  maintenance,
  onRetry,
  retrying = false,
}: {
  maintenance: MaintenanceStatus;
  onRetry: () => void;
  retrying?: boolean;
}) {
  const t = useTranslations('system.maintenance');
  const locale = useLocale();
  const notice = maintenanceNotice(maintenance, locale);
  const minutes =
    maintenance.retryAfterSeconds === null
      ? null
      : Math.max(1, Math.round(maintenance.retryAfterSeconds / 60));
  return (
    <section
      data-system="maintenance"
      aria-labelledby="maintenance-title"
      className="mx-auto flex max-w-lg flex-col items-center gap-4 py-12 text-center"
    >
      <WrenchIcon aria-hidden="true" className="size-10 text-text-secondary" />
      <h1 id="maintenance-title" className="text-2xl font-semibold text-text-primary">
        {t('title')}
      </h1>
      <p className="text-text-secondary">{t('description')}</p>
      {notice ? (
        <p
          lang={notice.lang}
          dir={notice.lang === 'fa' ? 'rtl' : 'ltr'}
          className="w-full rounded-lg border border-border bg-surface p-4 text-text-primary"
        >
          {notice.text}
        </p>
      ) : null}
      {minutes !== null ? (
        <p className="text-sm text-text-secondary">{t('retryIn', { minutes })}</p>
      ) : null}
      <Button variant="outline" onClick={onRetry} disabled={retrying}>
        <RefreshCwIcon aria-hidden="true" className={cn(retrying && 'animate-spin')} />
        {t('retry')}
      </Button>
    </section>
  );
}

/** A non-blocking notice for the public auth pages while maintenance is on. */
export function MaintenanceBanner({ maintenance }: { maintenance: MaintenanceStatus }) {
  const t = useTranslations('system.maintenance');
  const locale = useLocale();
  const notice = maintenanceNotice(maintenance, locale);
  return (
    <div
      role="status"
      data-system="maintenance-banner"
      className="mb-6 flex flex-col gap-1 rounded-lg border border-border bg-surface-secondary p-4 text-sm"
    >
      <p className="font-medium text-text-primary">{t('title')}</p>
      <p className="text-text-secondary">{t('banner')}</p>
      {notice ? (
        <p
          lang={notice.lang}
          dir={notice.lang === 'fa' ? 'rtl' : 'ltr'}
          className="text-text-primary"
        >
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
