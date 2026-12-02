import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { RecommendationsView } from '@/components/insights/recommendations-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> =
  sectionMetadata('insights');

/**
 * `/{locale}/insights` — evidence-backed insights (backlog P6-03, ADR-0057): rule-based
 * observations about the user's habits and tasks with their numbers, confidence, a suggested
 * action and a success measure — with the recommendation lifecycle (P6-04, ADR-0058): Active /
 * Accepted / Archived tabs, accept, "not for me" with a reason, dismiss. The server renders only
 * the static frame; data loads in the browser after the `AuthGate` (ADR-0020).
 */
export default async function InsightsPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('insights')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('insights')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <RecommendationsView />
    </div>
  );
}
