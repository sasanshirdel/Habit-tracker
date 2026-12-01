import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { JournalView } from '@/components/journal/journal-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('journal');

/**
 * `/{locale}/journal` — the private journal (backlog P5-03, ADR-0051): entries with tags and an
 * optional mood, autosave with conflict handling, Persian-aware search with highlighted matches,
 * and a month calendar of the days with entries. The existing Journal section of the navigation
 * (P1-11). The server renders only the static frame; data loads in the browser after the
 * `AuthGate` (ADR-0020).
 */
export default async function JournalPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('journal')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('journal')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <JournalView />
      </Suspense>
    </div>
  );
}
