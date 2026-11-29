import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { GoalsView } from '@/components/goals/goals-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('goals');

/**
 * `/{locale}/goals` — the goals list (backlog P4-01, ADR-0039). The server renders only the static
 * frame; the list loads in the browser after the `AuthGate` confirmed the session (ADR-0020).
 */
export default async function GoalsPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('goals')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('goals')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <GoalsView />
    </div>
  );
}
