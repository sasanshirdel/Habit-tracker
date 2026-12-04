import { ChevronLeftIcon } from 'lucide-react';
import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ClearOfflineDataCard } from '@/components/offline/clear-offline-data-card';
import { parseLocale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { OFFLINE_HELP_FACTS } from '@/lib/offline/help-facts';

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const [t, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'settings.offline' }),
    getTranslations({ locale, namespace: 'meta' }),
  ]);
  return { title: `${t('title')} · ${tMeta('title')}` };
}

/** The sections of the page and the message keys of their points, in display order. */
const SECTIONS = [
  { id: 'offline', points: ['offlineOpen', 'offlineActions', 'offlineOnline', 'offlineCold'] },
  { id: 'sync', points: ['syncOrder', 'syncFailed', 'syncConflict', 'syncLimit'] },
  { id: 'device', points: ['deviceKept', 'deviceNever', 'deviceClear'] },
  {
    id: 'notifications',
    points: [
      'notificationsAndroid',
      'notificationsIos',
      'notificationsOther',
      'notificationsQuiet',
    ],
  },
  { id: 'reminders', points: ['remindersTiming', 'remindersOffline', 'remindersZone'] },
  { id: 'browsers', points: ['browsersTested', 'browsersTime'] },
] as const;

/**
 * `/{locale}/settings/offline` — "Offline and devices" (backlog P8-08, #76): a static help page
 * with the user-facing part of `docs/pwa-offline.md` — what works offline, sync and conflicts,
 * what the device keeps (with the P8-02 "Offline data" clear button), notifications per platform,
 * reminder timing and browser support. Numbers come from {@link OFFLINE_HELP_FACTS}, which tests
 * keep equal to the code. No user data: the server renders the same page for everyone (ADR-0020).
 */
export default async function OfflineHelpPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([
    getTranslations('nav'),
    getTranslations('settings.offline'),
  ]);
  const values = {
    count: OFFLINE_HELP_FACTS.queueCap,
    min: OFFLINE_HELP_FACTS.reminderMinDelayMinutes,
    max: OFFLINE_HELP_FACTS.reminderMaxDelayMinutes,
  };
  return (
    <div className="flex flex-col gap-6" data-offline-help="">
      <div className="flex flex-col gap-2">
        <Link
          href="/settings"
          className="inline-flex min-h-11 items-center gap-1 self-start rounded-md text-sm text-text-secondary outline-none hover:text-text-primary focus-visible:ring-[3px] focus-visible:ring-accent/50"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          {tNav('settings')}
        </Link>
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{t('title')}</h1>
        <p className="text-text-secondary">{t('intro')}</p>
      </div>
      {SECTIONS.map((section) => (
        <section
          key={section.id}
          aria-labelledby={`offline-help-${section.id}`}
          data-offline-help-section={section.id}
          className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
        >
          <h2 id={`offline-help-${section.id}`} className="font-medium text-text-primary">
            {t(`${section.id}Title`)}
          </h2>
          <ul className="flex list-disc flex-col gap-2 ps-5 text-sm text-text-secondary">
            {section.points.map((key) => (
              <li key={key}>{t(key, values)}</li>
            ))}
          </ul>
          {section.id === 'notifications' ? (
            <Link
              href="/settings/notifications"
              data-offline-help-notifications=""
              className="inline-flex min-h-11 items-center self-start rounded-md text-sm font-medium text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50"
            >
              {t('notificationsLink')}
            </Link>
          ) : null}
        </section>
      ))}
      <ClearOfflineDataCard />
    </div>
  );
}
