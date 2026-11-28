import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { HabitsView } from '@/components/habits/habits-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('habits');

/**
 * `/{locale}/habits` — the weekly habit matrix (backlog P3-07, ADR-0035). The server renders only
 * the static frame; the matrix loads in the browser after the `AuthGate` confirmed the session
 * (ADR-0020: no user data in server HTML).
 */
export default async function HabitsPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('habits')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('habits')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <HabitsView />
    </div>
  );
}
