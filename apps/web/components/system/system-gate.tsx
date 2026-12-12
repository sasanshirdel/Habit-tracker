'use client';

import { buttonVariants } from '@habit/ui';
import { CircleSlashIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Link, usePathname } from '@/lib/i18n/navigation';
import { appHomeHref } from '@/lib/navigation/sections';
import { activeMaintenance, isModuleAvailable, moduleForPath } from '@/lib/system/status';
import { MaintenanceBanner, MaintenanceScreen } from './maintenance-screen';
import { useSystemStatus } from './system-status-provider';

/**
 * Holds the signed-in app's pages back while the service is in maintenance (the maintenance
 * screen) or while the page's optional module is switched off (a short "not available" notice
 * with a way home) — backlog P10-12, ADR-0091. Wraps the `AuthGate`, so the maintenance screen
 * shows even though the session check itself answers 503. UX only: the API is the authority.
 */
export function SystemGate({ children }: { children: ReactNode }) {
  const { status, refresh, refreshing } = useSystemStatus();
  const pathname = usePathname();
  const maintenance = activeMaintenance(status);
  if (maintenance) {
    return <MaintenanceScreen maintenance={maintenance} onRetry={refresh} retrying={refreshing} />;
  }
  if (!isModuleAvailable(status, moduleForPath(pathname))) return <ModuleUnavailable />;
  return children;
}

function ModuleUnavailable() {
  const t = useTranslations('system.unavailable');
  return (
    <section
      data-system="module-unavailable"
      aria-labelledby="module-unavailable-title"
      className="mx-auto flex max-w-lg flex-col items-center gap-4 py-12 text-center"
    >
      <CircleSlashIcon aria-hidden="true" className="size-10 text-text-secondary" />
      <h1 id="module-unavailable-title" className="text-2xl font-semibold text-text-primary">
        {t('title')}
      </h1>
      <p className="text-text-secondary">{t('description')}</p>
      <Link href={appHomeHref} className={buttonVariants({ variant: 'outline' })}>
        {t('home')}
      </Link>
    </section>
  );
}

/** The maintenance notice above the public auth pages (they stay usable for reading). */
export function AuthMaintenanceNotice() {
  const { status } = useSystemStatus();
  const maintenance = activeMaintenance(status);
  return maintenance ? <MaintenanceBanner maintenance={maintenance} /> : null;
}
