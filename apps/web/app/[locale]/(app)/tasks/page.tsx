import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { sectionMetadata } from '@/components/shell/section-page';
import { TasksView } from '@/components/tasks/tasks-view';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string }> };

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('tasks');

/**
 * `/{locale}/tasks` — the task views (backlog P4-06, ADR-0043): list, calendar, board and the
 * Eisenhower matrix (P4-08, ADR-0046), chosen with `?view=`. The server renders only the static frame; the tasks load in the browser after the
 * `AuthGate` confirmed the session (ADR-0020). `useSearchParams` needs the Suspense boundary.
 */
export default async function TasksPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('tasks')]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('tasks')}</h1>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      <Suspense fallback={null}>
        <TasksView />
      </Suspense>
    </div>
  );
}
