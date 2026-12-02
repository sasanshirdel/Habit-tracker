import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { DashboardView } from '@/components/analytics/dashboard-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> =
  sectionMetadata('overview');

/**
 * `/{locale}/overview` — the performance dashboard (backlog P6-02, ADR-0056): completion,
 * consistency, streaks, the completion trend, the heatmap, the weekday comparison, goals, tasks
 * and focus, every value a P6-01 registry metric (ADR-0055). The server renders only the static
 * frame; data loads in the browser after the `AuthGate` (ADR-0020).
 */
export default async function OverviewPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([
    getTranslations('nav'),
    getTranslations('analytics.dashboard'),
  ]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('overview')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <DashboardView />
    </div>
  );
}
