import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { GoalDetailView } from '@/components/goals/goal-detail-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string; goalId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('goals');

/**
 * `/{locale}/goals/{goalId}` — a goal's page (backlog P4-01, ADR-0039). The server renders only the
 * frame (ADR-0020: no user data in server HTML); an id that cannot be a goal id renders the
 * not-found page; an unknown, deleted or another user's goal is the page's not-found state.
 */
export default async function GoalDetailPage({ params }: PageProps) {
  const { locale: raw, goalId } = await params;
  const locale = parseLocale(raw);
  if (!locale || !UUID.test(goalId)) notFound();
  setRequestLocale(locale);
  return <GoalDetailView goalId={goalId.toLowerCase()} />;
}
