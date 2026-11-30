import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { FocusView } from '@/components/focus/focus-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('focus');

/**
 * `/{locale}/focus` — focus sessions and the Pomodoro timer (backlog P5-01, ADR-0049): the timer
 * (drawn from server timestamps, so a reload or a sleeping tab loses nothing), task / goal links
 * (`?taskId=` / `?goalId=` preselect them), a distraction-free view, today's focus against the
 * daily target, and the history. The existing Focus section of the navigation (P1-11). The server
 * renders only the static frame; data loads in the browser after the `AuthGate` (ADR-0020).
 */
export default async function FocusPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('focus')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('focus')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <FocusView />
      </Suspense>
    </div>
  );
}
