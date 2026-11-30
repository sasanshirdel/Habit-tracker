'use client';

import type { CalendarSystem } from '@habit/localization';
import type { Review, ReviewAnswers, ReviewKind, ReviewPreview } from '@habit/shared-types';
import { REVIEW_LIMITS } from '@habit/shared-types';
import { Alert, Button, cn, toast } from '@habit/ui';
import { CheckIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import { Link } from '@/lib/i18n/navigation';
import { useCompleteReview, useDeleteReview, useSaveReview } from '@/lib/reviews/queries';
import { ReviewMetrics } from './review-metrics';

export const REVIEW_STEPS = ['summary', 'reflect', 'focus', 'finish'] as const;
type Step = (typeof REVIEW_STEPS)[number];

const TEXTAREA =
  'min-h-24 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 disabled:opacity-60 md:text-sm';

/** Autosave waits this long after the last keystroke. */
export const AUTOSAVE_DELAY_MS = 800;

type Draft = ReviewAnswers & { rating: number | null };
type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

const draftOf = (review: Review | null): Draft => ({
  wentWell: review?.answers.wentWell ?? null,
  wentBadly: review?.answers.wentBadly ?? null,
  lessons: review?.answers.lessons ?? null,
  nextFocus: review?.answers.nextFocus ?? null,
  rating: review?.rating ?? null,
});

/**
 * The guided review of one period (backlog P4-09, ADR-0047): 1) the planned-versus-actual
 * summary, 2) reflection questions and a rating, 3) the focus for the next period, 4) finish
 * (complete, which freezes the numbers). Answers autosave as a draft a moment after typing stops
 * and when a step is left; the parent keys this component by period, so changing the period
 * starts a fresh flow.
 */
export function ReviewFlow({
  preview,
  kind,
  date,
  calendar,
}: {
  preview: ReviewPreview;
  kind: ReviewKind;
  date: string;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('reviews');
  const errorMessage = useErrorMessage();
  const save = useSaveReview();
  const complete = useCompleteReview();
  const remove = useDeleteReview();
  const [review, setReview] = useState<Review | null>(preview.review);
  const [draft, setDraft] = useState<Draft>(() => draftOf(preview.review));
  const [step, setStep] = useState<Step>(
    preview.review?.status === 'completed' ? 'finish' : 'summary',
  );
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const draftRef = useRef(draft);
  const versionRef = useRef<number | undefined>(preview.review?.version);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<Review | null> | null>(null);
  const pending = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const ids = useId();
  const notStarted = preview.periodStart > preview.today;
  const completed = review?.status === 'completed';
  const metrics = completed && review.metrics ? review.metrics : preview.metrics;

  useEffect(() => {
    if (moved.current) headingRef.current?.focus();
  }, [step]);

  const persist = async (): Promise<Review | null> => {
    if (inFlight.current) {
      pending.current = true;
      return inFlight.current;
    }
    const run = (async () => {
      setSaveState('saving');
      try {
        const saved = await save.mutateAsync({
          kind,
          date,
          ...draftRef.current,
          ...(versionRef.current === undefined ? {} : { expectedVersion: versionRef.current }),
        });
        versionRef.current = saved.version;
        setReview(saved);
        setSaveState('saved');
        return saved;
      } catch (error) {
        setSaveState(
          isApiError(error) && (error.code === 'VERSION_CONFLICT' || error.code === 'NOT_FOUND')
            ? 'conflict'
            : 'error',
        );
        return null;
      }
    })();
    inFlight.current = run;
    const result = await run;
    inFlight.current = null;
    if (pending.current) {
      pending.current = false;
      return persist();
    }
    return result;
  };
  const persistRef = useRef(persist);
  useEffect(() => {
    persistRef.current = persist;
  });

  const flush = async (): Promise<Review | null> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
      return persistRef.current();
    }
    return inFlight.current ?? review;
  };

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
        void persistRef.current();
      }
    },
    [],
  );

  const change = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    const next = { ...draftRef.current, [key]: value };
    draftRef.current = next;
    setDraft(next);
    if (saveState === 'conflict') return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void persistRef.current();
    }, AUTOSAVE_DELAY_MS);
  };

  const go = (next: Step) => {
    moved.current = true;
    void flush();
    setStep(next);
  };
  const index = REVIEW_STEPS.indexOf(step);

  const onComplete = async () => {
    const current = (await flush()) ?? (review ? review : await persistRef.current());
    if (!current) return;
    try {
      const done = await complete.mutateAsync({
        id: current.id,
        version: versionRef.current ?? current.version,
      });
      versionRef.current = done.version;
      setReview(done);
      toast({ variant: 'success', title: t('toast.completed') });
    } catch (error) {
      toast({ variant: 'error', title: t('toast.failed'), description: errorMessage(error) });
    }
  };

  const onDelete = async () => {
    if (!review) return;
    try {
      await remove.mutateAsync({ id: review.id, version: versionRef.current ?? review.version });
      versionRef.current = undefined;
      setReview(null);
      setDraft(draftOf(null));
      draftRef.current = draftOf(null);
      setConfirmDelete(false);
      setSaveState('idle');
      moved.current = true;
      setStep('summary');
      toast({ variant: 'success', title: t('toast.deleted') });
    } catch (error) {
      toast({ variant: 'error', title: t('toast.failed'), description: errorMessage(error) });
    }
  };

  const answerField = (key: 'wentWell' | 'wentBadly' | 'lessons' | 'nextFocus') => {
    const id = `${ids}-${key}`;
    return (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={id} className="font-medium text-text-primary">
          {t(`questions.${key}`)}
        </label>
        <p id={`${id}-hint`} className="text-sm text-text-secondary">
          {t(`hints.${key}`)}
        </p>
        <textarea
          id={id}
          dir="auto"
          rows={3}
          maxLength={REVIEW_LIMITS.answerMaxLength}
          aria-describedby={`${id}-hint`}
          className={TEXTAREA}
          disabled={notStarted}
          value={draft[key] ?? ''}
          onChange={(e) => change(key, e.target.value === '' ? null : e.target.value)}
          data-review-answer={key}
        />
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4" data-review-flow="" data-review-step={step}>
      <ol
        aria-label={t('steps.label')}
        className="grid grid-cols-4 gap-1 rounded-lg border border-border p-1"
      >
        {REVIEW_STEPS.map((s, i) => (
          <li key={s} className="min-w-0">
            <button
              type="button"
              aria-current={s === step ? 'step' : undefined}
              onClick={() => go(s)}
              className={cn(
                'flex min-h-11 w-full flex-col items-center justify-center gap-0.5 rounded-md px-1 py-1 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 sm:flex-row sm:gap-2 sm:text-sm',
                s === step
                  ? 'bg-accent/15 font-semibold text-text-primary'
                  : 'text-text-secondary hover:bg-surface-secondary',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full border text-xs',
                  s === step ? 'border-accent' : 'border-border-strong',
                )}
              >
                {i < index || (s === 'finish' && completed) ? (
                  <CheckIcon className="size-3.5" />
                ) : (
                  t('steps.number', { n: i + 1 })
                )}
              </span>
              <span className="truncate">{t(`steps.${s}`)}</span>
              <span className="sr-only">
                {i < index ? t('steps.done') : s === step ? t('steps.current') : ''}
              </span>
            </button>
          </li>
        ))}
      </ol>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-xl font-semibold text-text-primary outline-none"
          data-review-step-heading=""
        >
          {t('steps.heading', {
            n: index + 1,
            total: REVIEW_STEPS.length,
            title: t(`steps.${step}`),
          })}
        </h2>
        <p
          role="status"
          aria-live="polite"
          className="text-sm text-text-secondary"
          data-review-save={saveState}
        >
          {saveState === 'idle' ? '' : t(`save.${saveState}`)}
        </p>
      </div>

      {notStarted && <Alert tone="info">{t('notStarted')}</Alert>}
      {saveState === 'conflict' && <Alert tone="danger">{t('save.conflictHint')}</Alert>}

      {step === 'summary' && (
        <div className="flex flex-col gap-3">
          {completed && <p className="text-sm text-text-secondary">{t('frozen')}</p>}
          <ReviewMetrics metrics={metrics} calendar={calendar} />
        </div>
      )}

      {step === 'reflect' && (
        <div className="flex flex-col gap-4">
          {answerField('wentWell')}
          {answerField('wentBadly')}
          {answerField('lessons')}
          <fieldset className="flex flex-col gap-1.5" disabled={notStarted}>
            <legend className="font-medium text-text-primary">{t('rating.label')}</legend>
            <div className="flex flex-wrap gap-2" data-review-rating="">
              {[1, 2, 3, 4, 5].map((value) => {
                const id = `${ids}-rating-${value}`;
                return (
                  <div key={value}>
                    <input
                      id={id}
                      type="radio"
                      name={`${ids}-rating`}
                      className="peer sr-only"
                      aria-label={t('rating.option', { value })}
                      checked={draft.rating === value}
                      onChange={() => change('rating', value)}
                    />
                    <label
                      htmlFor={id}
                      className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md border border-border-strong px-3 text-text-primary peer-checked:border-accent peer-checked:bg-accent/15 peer-checked:font-semibold peer-focus-visible:ring-[3px] peer-focus-visible:ring-accent/50"
                    >
                      {t('rating.value', { value })}
                    </label>
                  </div>
                );
              })}
              {draft.rating !== null && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => change('rating', null)}
                >
                  {t('rating.clear')}
                </Button>
              )}
            </div>
            <p className="text-sm text-text-secondary">{t('rating.hint')}</p>
          </fieldset>
        </div>
      )}

      {step === 'focus' && <div className="flex flex-col gap-4">{answerField('nextFocus')}</div>}

      {step === 'finish' && (
        <div className="flex flex-col gap-4" data-review-finish="">
          {completed ? (
            <Alert tone="success" data-review-completed="">
              {t('completedNote')}
            </Alert>
          ) : (
            <p className="text-text-secondary">{t('finishHint')}</p>
          )}
          <dl className="flex flex-col gap-3">
            {(['wentWell', 'wentBadly', 'lessons', 'nextFocus'] as const).map((key) => (
              <div key={key} className="flex flex-col gap-0.5">
                <dt className="text-sm font-medium text-text-secondary">{t(`questions.${key}`)}</dt>
                <dd dir="auto" className="whitespace-pre-wrap text-text-primary">
                  {draft[key] ?? t('noAnswer')}
                </dd>
              </div>
            ))}
            <div className="flex flex-col gap-0.5">
              <dt className="text-sm font-medium text-text-secondary">{t('rating.label')}</dt>
              <dd className="text-text-primary">
                {draft.rating === null
                  ? t('noAnswer')
                  : t('rating.option', { value: draft.rating })}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-2">
            {!completed && (
              <Button
                type="button"
                className="min-h-11"
                disabled={notStarted || complete.isPending}
                onClick={() => void onComplete()}
                data-review-complete=""
              >
                <CheckIcon aria-hidden="true" />
                {t('complete')}
              </Button>
            )}
            <Button asChild variant="outline" className="min-h-11">
              <Link
                href={`/planner?view=${kind === 'weekly' ? 'week' : 'day'}&date=${preview.periodStart}`}
              >
                {t('backToPlanner')}
              </Link>
            </Button>
            {review &&
              (confirmDelete ? (
                <>
                  <Button
                    type="button"
                    variant="danger"
                    className="min-h-11"
                    disabled={remove.isPending}
                    onClick={() => void onDelete()}
                  >
                    {t('deleteConfirm')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t('deleteCancel')}
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('delete')}
                </Button>
              ))}
          </div>
        </div>
      )}

      <div className="flex justify-between gap-2 border-t border-border pt-4">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={index === 0}
          onClick={() => go(REVIEW_STEPS[index - 1]!)}
        >
          {t('back')}
        </Button>
        {index < REVIEW_STEPS.length - 1 && (
          <Button
            type="button"
            className="min-h-11"
            onClick={() => go(REVIEW_STEPS[index + 1]!)}
            data-review-next=""
          >
            {t('next')}
          </Button>
        )}
      </div>
    </div>
  );
}
