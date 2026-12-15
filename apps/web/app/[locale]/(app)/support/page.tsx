import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SupportView } from '@/components/support/support-view';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const [t, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'support' }),
    getTranslations({ locale, namespace: 'meta' }),
  ]);
  return { title: `${t('title')} · ${tMeta('title')}` };
}

/**
 * `/{locale}/support` — contact the support team (backlog P10-11 part 1, ADR-0098): open a
 * ticket, read replies, answer. Reached from Settings; not a primary section. The server renders
 * only the static frame; tickets load in the browser after the `AuthGate` (ADR-0020).
 */
export default async function SupportPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const t = await getTranslations('support');
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{t('title')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <SupportView />
    </div>
  );
}
