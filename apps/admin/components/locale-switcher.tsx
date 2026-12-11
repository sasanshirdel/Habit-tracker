'use client';

import { useLocale, useTranslations } from 'next-intl';
import { locales } from '@/lib/i18n/config';
import { Link, usePathname } from '@/lib/i18n/navigation';

/** Switches between fa and en on the same page. */
export function LocaleSwitcher() {
  const t = useTranslations('locale');
  const current = useLocale();
  const pathname = usePathname();
  return (
    <nav aria-label={t('label')} className="flex gap-3 text-sm">
      {locales
        .filter((locale) => locale !== current)
        .map((locale) => (
          <Link
            key={locale}
            href={pathname}
            locale={locale}
            className="text-accent underline-offset-4 hover:underline"
          >
            {t(locale)}
          </Link>
        ))}
    </nav>
  );
}
