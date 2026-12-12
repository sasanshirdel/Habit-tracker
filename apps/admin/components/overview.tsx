'use client';

import { useTranslations } from 'next-intl';
import { Dashboard } from './dashboard';
import { useDateTime } from './format';
import { useSession } from './session-provider';

/**
 * Overview (P10-06): the signed-in admin's session facts and, with `dashboard.read`, the owner
 * dashboard metrics (part 2, ADR-0090) — aggregate-only numbers computed by the server. The
 * permission check here is UX only; the API refuses the metrics without it.
 */
export function Overview() {
  const t = useTranslations('overview');
  const { session } = useSession();
  const dateTime = useDateTime();
  if (!session?.admin) return null;
  return (
    <section className="max-w-5xl space-y-6">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <div className="rounded-md border border-border bg-surface p-4">
          <dt className="text-text-secondary">{t('sessionEnds')}</dt>
          <dd className="mt-1 font-medium">{dateTime(session.expiresAt)}</dd>
        </div>
        <div className="rounded-md border border-border bg-surface p-4">
          <dt className="text-text-secondary">{t('stepUpUntil')}</dt>
          <dd className="mt-1 font-medium">
            {session.stepUpExpiresAt ? dateTime(session.stepUpExpiresAt) : t('stepUpNone')}
          </dd>
        </div>
      </dl>
      {session.permissions.includes('dashboard.read') ? <Dashboard /> : null}
    </section>
  );
}
