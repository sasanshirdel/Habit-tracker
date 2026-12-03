import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { CoachView } from '@/components/ai/coach-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('coach');

/**
 * `/{locale}/coach` — the AI coach (backlog P7-05, ADR-0065): conversations with the opt-in coach
 * of ADR-0063 and confirm / reject of its proposed actions (ADR-0064), with `?c=<conversation>`
 * and `?view=list` (phones). The server renders only the static frame; everything loads in the
 * browser after the `AuthGate` confirmed the session (ADR-0020). `useSearchParams` needs the
 * Suspense boundary.
 */
export default async function CoachPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('coach')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('coach')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <CoachView />
      </Suspense>
    </div>
  );
}
