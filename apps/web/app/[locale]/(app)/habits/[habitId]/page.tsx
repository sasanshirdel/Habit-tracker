import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { HabitDetailView } from '@/components/habits/detail/habit-detail-view';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';

type PageProps = { params: Promise<{ locale: string; habitId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const generateMetadata: (props: PageProps) => Promise<Metadata> = sectionMetadata('habits');

/**
 * `/{locale}/habits/{habitId}` — the habit detail page (backlog P3-09, ADR-0037). The server
 * renders only the frame (ADR-0020: no user data in server HTML, so the habit's name is not in
 * the title either); the page loads in the browser after the `AuthGate` confirmed the session. An
 * id that cannot be a habit id renders the not-found page here (`noindex`; the HTTP status stays
 * 200 because Next.js 16.4 has already streamed the app shell — see `[...rest]/page.tsx`); an
 * unknown, deleted or another user's habit is the page's not-found state (the API answers 404).
 */
export default async function HabitDetailPage({ params }: PageProps) {
  const { locale: raw, habitId } = await params;
  const locale = parseLocale(raw);
  if (!locale || !UUID.test(habitId)) notFound();
  setRequestLocale(locale);
  return <HabitDetailView habitId={habitId.toLowerCase()} />;
}
