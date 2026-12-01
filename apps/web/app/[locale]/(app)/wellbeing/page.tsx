import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { WellbeingView } from '@/components/wellbeing/wellbeing-view';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const [t, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'wellbeing' }),
    getTranslations({ locale, namespace: 'meta' }),
  ]);
  return { title: `${t('title')} · ${tMeta('title')}` };
}

/**
 * `/{locale}/wellbeing` — optional mood, energy and stress check-ins (backlog P5-05, ADR-0053).
 * Reached from Settings → Wellbeing and the journal's check-in prompt; not a primary section of
 * its own (no nav item, PRD §2.3). Off by default: until the user opts in, the page only explains
 * how. The server renders only the static frame; data loads in the browser after the `AuthGate`
 * (ADR-0020).
 */
export default async function WellbeingPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const t = await getTranslations('wellbeing');
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{t('title')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <WellbeingView />
    </div>
  );
}
