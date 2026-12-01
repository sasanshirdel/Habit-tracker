'use client';

import { Button } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useId } from 'react';

/** The mood scale (`JOURNAL_LIMITS.moodMin`..`moodMax`). */
export const MOODS = [1, 2, 3, 4, 5] as const;
export type Mood = (typeof MOODS)[number];

/**
 * Optional mood 1–5 (P5-03): five toggle buttons named in words; pressing the chosen one again
 * clears it. Numbers use the locale's digits.
 */
export function MoodPicker({
  value,
  onChange,
}: {
  value: number | null;
  onChange: (mood: number | null) => void;
}) {
  const t = useTranslations('journal');
  const locale = useLocale();
  const id = useId();
  const digits = new Intl.NumberFormat(locale);
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-labelledby={`${id}-label`}>
      <span id={`${id}-label`} className="text-sm font-medium text-text-primary">
        {t('mood.label')}
      </span>
      <div className="flex flex-wrap gap-2">
        {MOODS.map((mood) => (
          <Button
            key={mood}
            type="button"
            variant={value === mood ? 'primary' : 'outline'}
            aria-pressed={value === mood}
            className="min-h-11 min-w-11"
            data-mood={mood}
            onClick={() => onChange(value === mood ? null : mood)}
          >
            <span aria-hidden="true">{digits.format(mood)}</span>
            <span className="max-sm:sr-only">{t(`mood.levels.${mood}`)}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}
