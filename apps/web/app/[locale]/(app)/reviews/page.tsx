import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { ReviewsView } from '@/components/reviews/reviews-view';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const [t, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'reviews' }),
    getTranslations({ locale, namespace: 'meta' }),
  ]);
  return { title: `${t('title')} · ${tMeta('title')}` };
}

/**
 * `/{locale}/reviews` — guided daily and weekly reviews (backlog P4-09, ADR-0047): planned versus
 * actual, reflection, focus for the next period, and the history. Reached from the planner
 * ("Review today" / "Review this week"); not a primary section of its own (PRD §2.3). The server
 * renders only the static frame; data loads in the browser after the `AuthGate` (ADR-0020).
 */
export default async function ReviewsPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const t = await getTranslations('reviews');
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{t('title')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <ReviewsView />
      </Suspense>
    </div>
  );
}
