'use client';

import type { WellbeingMetric } from '@habit/shared-types';
import { Button } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useId } from 'react';

/** The 1..5 scale of every wellbeing metric (`WELLBEING_LIMITS.scaleMin`..`scaleMax`). */
export const LEVELS = [1, 2, 3, 4, 5] as const;

/**
 * One wellbeing metric on a 1–5 scale (P5-05, ADR-0053): five toggle buttons, each named in words
 * (not colour alone) and numbered ("4 Good"); pressing the chosen one again clears it. Numbers use the locale's digits;
 * on phones the words are read by assistive technology only so the row fits 360 px.
 */
export function ScalePicker({
  metric,
  value,
  onChange,
}: {
  metric: WellbeingMetric;
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  const t = useTranslations('wellbeing');
  const locale = useLocale();
  const id = useId();
  const digits = new Intl.NumberFormat(locale);
  return (
    <div
      className="flex flex-col gap-1.5"
      role="group"
      aria-labelledby={`${id}-label`}
      data-scale={metric}
    >
      <span id={`${id}-label`} className="text-sm font-medium text-text-primary">
        {t(`metrics.${metric}`)}
        {value !== null ? (
          <span className="font-normal text-text-secondary">
            {' · '}
            {t(`levels.${metric}.${value as 1 | 2 | 3 | 4 | 5}`)}
          </span>
        ) : null}
      </span>
      <div className="grid grid-cols-5 gap-1.5 sm:flex sm:flex-wrap sm:gap-2">
        {LEVELS.map((level) => (
          <Button
            key={level}
            type="button"
            variant={value === level ? 'primary' : 'outline'}
            aria-pressed={value === level}
            className="min-h-11 min-w-11 px-2"
            data-level={level}
            onClick={() => onChange(value === level ? null : level)}
          >
            <span>{digits.format(level)}</span>{' '}
            <span className="max-sm:sr-only">{t(`levels.${metric}.${level}`)}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}
