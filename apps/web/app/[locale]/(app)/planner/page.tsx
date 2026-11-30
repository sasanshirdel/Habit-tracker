import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { PlannerView } from '@/components/planner/planner-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('planner');

/**
 * `/{locale}/planner` — the daily / weekly planner (backlog P4-07, ADR-0045): time blocks, the
 * unscheduled-task tray, available hours and conflicts, with `?view=day|week` and `?date=`. The
 * server renders only the static frame; the plan loads in the browser after the `AuthGate`
 * confirmed the session (ADR-0020). `useSearchParams` needs the Suspense boundary.
 */
export default async function PlannerPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('planner')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('planner')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <PlannerView />
      </Suspense>
    </div>
  );
}
