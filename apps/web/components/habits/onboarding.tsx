'use client';

import {
  HABIT_LIMITS,
  HABIT_TEMPLATE_CATEGORIES,
  ONBOARDING_TIMES_OF_DAY,
  ONBOARDING_TIME_BUDGETS,
  habitTemplateCategoryOf,
  habitTemplateCreateInput,
  proposeStarterRoutine,
  type HabitTemplateCategoryId,
  type OnboardingTimeBudget,
  type OnboardingTimeOfDay,
} from '@habit/shared-validation';
import { Alert, Button, cn, Input, toast } from '@habit/ui';
import { SparklesIcon } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, type ReactNode } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { habitIconOf } from '@/lib/habits/icons';
import { useCreateFromTemplates } from '@/lib/habits/queries';
import { dismissOnboarding } from '@/lib/habits/templates';
import type { Locale } from '@/lib/i18n/config';
import { useTemplateScheduleText } from './template-library';

const STEPS = ['focus', 'budget', 'time', 'review'] as const;
type Step = (typeof STEPS)[number];

interface Proposal {
  templateId: string;
  name: string;
  selected: boolean;
}

const optionClass =
  'flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-text-primary has-checked:border-accent has-checked:bg-surface-secondary has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent';

/**
 * Guided onboarding (backlog P3-10, ADR-0038): shown in place of the empty habits screen until the
 * user skips or finishes it. Three short questions — focus areas, time per day, time of day — then
 * a starter routine of 3–5 habits from the template library to toggle and rename before adding
 * them in one request. "Skip" on every step; nothing blocks the app.
 */
export function Onboarding({ onFinish }: { onFinish: (outcome: 'skipped' | 'completed') => void }) {
  const t = useTranslations('habits.onboarding');
  const format = useFormatter();
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const headingId = useId();
  const create = useCreateFromTemplates();
  const scheduleText = useTemplateScheduleText();
  const [step, setStep] = useState<Step>('focus');
  const [focus, setFocus] = useState<HabitTemplateCategoryId[]>([]);
  const [budget, setBudget] = useState<OnboardingTimeBudget>('light');
  const [timeOfDay, setTimeOfDay] = useState<OnboardingTimeOfDay>('morning');
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const index = STEPS.indexOf(step);
  const routine = proposeStarterRoutine({ focus, budget, timeOfDay });

  const finish = (outcome: 'skipped' | 'completed') => {
    dismissOnboarding(outcome);
    onFinish(outcome);
  };
  const next = () => {
    if (step === 'time') {
      setProposals(
        routine.map((r) => ({
          templateId: r.template.id,
          name: r.template.text[locale].name,
          selected: true,
        })),
      );
    }
    setStep(STEPS[index + 1]!);
  };
  const back = () => setStep(STEPS[index - 1]!);
  const chosen = proposals.filter((p) => p.selected);
  const namesValid = chosen.every(
    (p) => p.name.trim().length > 0 && p.name.trim().length <= HABIT_LIMITS.nameMaxLength,
  );

  const submit = async () => {
    setError(null);
    try {
      const items = chosen.map((p) => {
        const starter = routine.find((r) => r.template.id === p.templateId)!;
        return {
          habit: {
            ...habitTemplateCreateInput(starter.template, locale, {
              preferredTime: starter.preferredTime,
            }),
            name: p.name.trim(),
          },
          categoryName: habitTemplateCategoryOf(starter.template).name[locale],
          templateId: p.templateId,
        };
      });
      await create.mutateAsync(items);
      toast({
        title: t('created', { count: items.length }),
        variant: 'success',
      });
      finish('completed');
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  let body: ReactNode;
  if (step === 'focus') {
    body = (
      <Choices legend={t('focus.question')} hint={t('focus.hint')}>
        {HABIT_TEMPLATE_CATEGORIES.map((c) => {
          const Icon = habitIconOf(c.icon);
          return (
            <label key={c.id} className={optionClass}>
              <input
                type="checkbox"
                className="size-5 accent-accent"
                checked={focus.includes(c.id)}
                onChange={(event) =>
                  setFocus((current) =>
                    event.target.checked ? [...current, c.id] : current.filter((id) => id !== c.id),
                  )
                }
                data-onboarding-focus={c.id}
              />
              <Icon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
              <span>{c.name[locale]}</span>
            </label>
          );
        })}
      </Choices>
    );
  } else if (step === 'budget') {
    body = (
      <Choices legend={t('budget.question')} hint={t('budget.hint')}>
        {ONBOARDING_TIME_BUDGETS.map((value) => (
          <label key={value} className={optionClass}>
            <input
              type="radio"
              name="onboarding-budget"
              className="size-5 accent-accent"
              checked={budget === value}
              onChange={() => setBudget(value)}
              data-onboarding-budget={value}
            />
            <span className="flex flex-col">
              <span>{t(`budget.${value}`)}</span>
              <span className="text-sm text-text-secondary">{t(`budget.${value}Hint`)}</span>
            </span>
          </label>
        ))}
      </Choices>
    );
  } else if (step === 'time') {
    body = (
      <Choices legend={t('time.question')} hint={t('time.hint')}>
        {ONBOARDING_TIMES_OF_DAY.map((value) => (
          <label key={value} className={optionClass}>
            <input
              type="radio"
              name="onboarding-time"
              className="size-5 accent-accent"
              checked={timeOfDay === value}
              onChange={() => setTimeOfDay(value)}
              data-onboarding-time={value}
            />
            <span>{t(`time.${value}`)}</span>
          </label>
        ))}
      </Choices>
    );
  } else {
    body = (
      <Choices legend={t('review.question')} hint={t('review.hint')}>
        {proposals.map((p, i) => {
          const starter = routine.find((r) => r.template.id === p.templateId);
          if (!starter) return null;
          const Icon = habitIconOf(starter.template.icon);
          const nameId = `onboarding-name-${p.templateId}`;
          return (
            <div
              key={p.templateId}
              className={cn(optionClass, 'cursor-default flex-wrap')}
              data-onboarding-proposal={p.templateId}
            >
              <input
                type="checkbox"
                className="size-5 accent-accent"
                checked={p.selected}
                aria-label={t('review.include', {
                  habit: p.name || starter.template.text[locale].name,
                })}
                onChange={(event) =>
                  setProposals((current) =>
                    current.map((x, j) => (j === i ? { ...x, selected: event.target.checked } : x)),
                  )
                }
              />
              <Icon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <label htmlFor={nameId} className="sr-only">
                  {t('review.name')}
                </label>
                <Input
                  id={nameId}
                  className="h-11"
                  value={p.name}
                  maxLength={HABIT_LIMITS.nameMaxLength}
                  disabled={!p.selected}
                  aria-invalid={p.selected && p.name.trim() === '' ? true : undefined}
                  onChange={(event) =>
                    setProposals((current) =>
                      current.map((x, j) => (j === i ? { ...x, name: event.target.value } : x)),
                    )
                  }
                />
                <span className="text-xs text-text-secondary">
                  {habitTemplateCategoryOf(starter.template).name[locale]} ·{' '}
                  {scheduleText(starter.template)}
                </span>
              </div>
            </div>
          );
        })}
      </Choices>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-5 rounded-lg border border-border bg-surface p-4 sm:p-6"
      data-onboarding={step}
    >
      <div className="flex flex-col gap-2">
        <p className="flex items-center gap-2 text-sm text-text-secondary">
          <SparklesIcon aria-hidden="true" className="size-4" />
          {t('progress', {
            step: format.number(index + 1),
            total: format.number(STEPS.length),
          })}
        </p>
        <h2 id={headingId} className="text-xl font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-text-secondary">{t('description')}</p>
      </div>
      {body}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          onClick={() => finish('skipped')}
          data-onboarding-skip=""
        >
          {t('skip')}
        </Button>
        <div className="flex flex-wrap gap-2">
          {index > 0 ? (
            <Button type="button" variant="outline" className="min-h-11" onClick={back}>
              {t('back')}
            </Button>
          ) : null}
          {step === 'review' ? (
            <Button
              type="button"
              className="min-h-11"
              disabled={chosen.length === 0 || !namesValid || create.isPending}
              onClick={() => void submit()}
              data-onboarding-create=""
            >
              {t('create', { count: chosen.length })}
            </Button>
          ) : (
            <Button
              type="button"
              className="min-h-11"
              disabled={step === 'focus' && focus.length === 0}
              onClick={next}
              data-onboarding-next=""
            >
              {t('next')}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

function Choices({
  legend,
  hint,
  children,
}: {
  legend: string;
  hint: string;
  children: ReactNode;
}) {
  const hintId = useId();
  return (
    <fieldset className="flex flex-col gap-3" aria-describedby={hintId}>
      <legend className="mb-1 font-medium text-text-primary">{legend}</legend>
      <p id={hintId} className="text-sm text-text-secondary">
        {hint}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}
