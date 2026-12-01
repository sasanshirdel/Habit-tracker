'use client';

import { Button } from '@habit/ui';
import { HeartPulseIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Link } from '@/lib/i18n/navigation';
import { useWellbeingSettings } from '@/lib/wellbeing/queries';

/**
 * A small check-in prompt on the journal page (P5-05, ADR-0053), shown only after the user opted
 * in to wellbeing check-ins; nothing renders while the feature is off, loading or failed.
 */
export function WellbeingPrompt() {
  const t = useTranslations('wellbeing.prompt');
  const settings = useWellbeingSettings();
  if (!settings.data?.enabled) return null;
  return (
    <aside
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-3"
      aria-label={t('title')}
      data-wellbeing-prompt=""
    >
      <span className="flex items-center gap-2 text-sm text-text-primary">
        <HeartPulseIcon aria-hidden="true" className="size-5 text-text-secondary" />
        {t('title')}
      </span>
      <Button asChild variant="outline" className="min-h-11">
        <Link href="/wellbeing">{t('action')}</Link>
      </Button>
    </aside>
  );
}
