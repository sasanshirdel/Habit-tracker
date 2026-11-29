'use client';

import { HABIT_TEMPLATE_CATEGORIES, type HabitTemplate } from '@habit/shared-validation';
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from '@habit/ui';
import { SearchIcon } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { colorClassesOf } from '@/lib/habits/format';
import { habitIconOf } from '@/lib/habits/icons';
import {
  ALL_TEMPLATE_CATEGORIES,
  filterTemplates,
  type TemplateCategoryFilter,
} from '@/lib/habits/templates';
import type { Locale } from '@/lib/i18n/config';

/** "Every day", "3 times a week", "Mon, Wed, Fri" — a template's schedule in a few words. */
export function useTemplateScheduleText() {
  const t = useTranslations('habits');
  const format = useFormatter();
  return (template: HabitTemplate): string => {
    const rule = template.schedule;
    switch (rule.kind) {
      case 'times_per_period':
        return t(rule.period === 'week' ? 'templates.timesPerWeek' : 'templates.timesPerMonth', {
          count: format.number(rule.timesPerPeriod),
        });
      case 'weekdays':
        return rule.daysOfWeek
          .map((d) => t(`form.isoWeekdays.${d}` as 'form.isoWeekdays.1'))
          .join(t('templates.listSeparator'));
      default:
        return t(`form.scheduleKinds.${rule.kind}`);
    }
  };
}

/**
 * The template library (backlog P3-10, ADR-0038): browse by category, search, open a template to
 * customise it in the habit dialog. A dialog over the habits screen (from its header and empty
 * state); full screen below `md` with 44 px targets.
 */
export function TemplateLibrary({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (template: HabitTemplate) => void;
}) {
  const t = useTranslations('habits.templates');
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      {open ? (
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-3xl max-md:inset-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:max-w-none! max-md:translate-y-0 max-md:content-start max-md:rounded-none max-md:border-0 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:pt-[calc(1.5rem+env(safe-area-inset-top))] max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))] motion-reduce:animate-none"
          data-template-library=""
        >
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>
          <LibraryBody onPick={onPick} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function LibraryBody({ onPick }: { onPick: (template: HabitTemplate) => void }) {
  const t = useTranslations('habits.templates');
  const locale = useLocale() as Locale;
  const searchId = useId();
  const [category, setCategory] = useState<TemplateCategoryFilter>(ALL_TEMPLATE_CATEGORIES);
  const [query, setQuery] = useState('');
  const scheduleText = useTemplateScheduleText();
  const templates = filterTemplates(locale, category, query);
  const chips: { id: TemplateCategoryFilter; label: string }[] = [
    { id: ALL_TEMPLATE_CATEGORIES, label: t('allCategories') },
    ...HABIT_TEMPLATE_CATEGORIES.map((c) => ({ id: c.id, label: c.name[locale] })),
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="relative">
        <label htmlFor={searchId} className="sr-only">
          {t('search')}
        </label>
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-text-secondary"
        />
        <Input
          id={searchId}
          type="search"
          className="h-11 ps-9"
          placeholder={t('searchPlaceholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          data-template-search=""
        />
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('categories')}>
        {chips.map((chip) => (
          <Button
            key={chip.id}
            type="button"
            size="sm"
            variant={category === chip.id ? 'primary' : 'outline'}
            aria-pressed={category === chip.id}
            className="min-h-11 rounded-full"
            onClick={() => setCategory(chip.id)}
            data-template-category={chip.id}
          >
            {chip.label}
          </Button>
        ))}
      </div>
      <p className="sr-only" aria-live="polite">
        {t('count', { count: templates.length })}
      </p>
      {templates.length === 0 ? (
        <p className="py-6 text-center text-sm text-text-secondary" data-template-empty="">
          {t('noResults')}
        </p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2" data-template-list="">
          {templates.map((template) => {
            const copy = template.text[locale];
            const Icon = habitIconOf(template.icon);
            const colors = colorClassesOf(template.color);
            return (
              <li key={template.id}>
                <button
                  type="button"
                  className="flex min-h-11 w-full items-start gap-3 rounded-lg border border-border bg-surface p-3 text-start transition-colors hover:bg-surface-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
                  onClick={() => onPick(template)}
                  aria-label={t('customizeLabel', { habit: copy.name })}
                  data-template-id={template.id}
                >
                  <span
                    className={cn(
                      'flex size-9 shrink-0 items-center justify-center rounded-full border text-text-primary',
                      colors.bg,
                      colors.border,
                    )}
                    aria-hidden="true"
                  >
                    <Icon className="size-4" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium text-text-primary">{copy.name}</span>
                    <span className="text-sm text-text-secondary">{copy.description}</span>
                    <span className="text-xs text-text-secondary">{scheduleText(template)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
