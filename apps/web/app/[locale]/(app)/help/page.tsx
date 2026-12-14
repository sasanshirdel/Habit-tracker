import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { HelpView } from '@/components/help/help-view';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const [t, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'help' }),
    getTranslations({ locale, namespace: 'meta' }),
  ]);
  return { title: `${t('title')} · ${tMeta('title')}` };
}

/**
 * `/{locale}/help` — help articles and FAQ written and published by admins (backlog P10-10 part
 * 1, ADR-0097). Reached from Settings; not a primary section (no nav item). Signed-in only for
 * now (ROADMAP decision #87). The server renders only the static frame; content loads in the
 * browser after the `AuthGate` (ADR-0020).
 */
export default async function HelpPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const t = await getTranslations('help');
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{t('title')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <HelpView />
    </div>
  );
}
