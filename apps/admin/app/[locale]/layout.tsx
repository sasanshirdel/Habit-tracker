import '@fontsource-variable/inter';
import '@fontsource-variable/vazirmatn';
import { Toaster, UiProvider } from '@habit/ui';
import type { Metadata } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { SessionProvider } from '@/components/session-provider';
import { getDirection, locales, parseLocale } from '@/lib/i18n/config';
import '../globals.css';

export const dynamicParams = false;

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  if (!locale) return {};
  const t = await getTranslations({ locale, namespace: 'meta' });
  // Never indexed, followed, archived or shown in previews (ADR-0089; also `X-Robots-Tag`).
  return {
    title: t('title'),
    robots: { index: false, follow: false, nocache: true, noarchive: true },
    referrer: 'no-referrer',
  };
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  // Render per request: the CSP nonce (proxy.ts) only reaches Next's scripts in a dynamic render.
  await connection();
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [headerStore, t] = await Promise.all([headers(), getTranslations('toast')]);
  const nonce = headerStore.get('x-nonce') ?? undefined;
  const dir = getDirection(locale);

  return (
    <html lang={locale} dir={dir} data-theme="system">
      <body className="min-h-dvh bg-background text-text-primary antialiased">
        <NextIntlClientProvider>
          <UiProvider dir={dir} nonce={nonce}>
            <SessionProvider>{children}</SessionProvider>
            <Toaster label={t('label')} regionLabel={t('region')} closeLabel={t('close')} />
          </UiProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
