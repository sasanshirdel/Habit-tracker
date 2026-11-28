import { THEME_COOKIE, parseThemePreference } from '@habit/ui';
import { setRequestLocale } from 'next-intl/server';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { LandingPage } from '@/components/landing/landing-page';
import { parseLocale } from '@/lib/i18n/config';

/**
 * The public landing page (ADR-0033). Landing vs app (ROADMAP decision #10, interim since P2-09):
 * the landing page stays at /{locale} and links to sign-up and sign-in; a signed-in visitor who
 * follows "Sign in" is sent straight on to the app (/{locale}/overview). No automatic redirect
 * from here (no session check on the public page). Reversible: one place to change.
 */
export default async function HomePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const cookieStore = await cookies();
  return (
    <LandingPage
      locale={locale}
      theme={parseThemePreference(cookieStore.get(THEME_COOKIE)?.value)}
      today={new Date()}
    />
  );
}
