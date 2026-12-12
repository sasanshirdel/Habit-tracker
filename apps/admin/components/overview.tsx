'use client';

import { Alert } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useDateTime } from './format';
import { useSession } from './session-provider';

/**
 * Overview (P10-06 part 1): the signed-in admin's session facts. The owner dashboard metrics
 * (users, actives, revenue, AI cost, health — aggregate-only, `dashboard.read`) are part 2 of
 * #92; until then the page says so instead of showing invented numbers.
 */
export function Overview() {
  const t = useTranslations('overview');
  const { session } = useSession();
  const dateTime = useDateTime();
  if (!session?.admin) return null;
  return (
    <section className="max-w-2xl space-y-6">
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
      <Alert tone="info">{t('metricsPending')}</Alert>
    </section>
  );
}
