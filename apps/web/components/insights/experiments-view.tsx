'use client';

import type { CalendarSystem } from '@habit/localization';
import { experimentPlanFromInsight } from '@habit/habit-engine';
import {
  EXPERIMENT_DURATIONS,
  EXPERIMENT_LIMITS,
  type Experiment,
  type ExperimentDuration,
  type ExperimentEvaluation,
  type ExperimentMetricId,
  type ExperimentSide,
  type ExperimentSuccessRule,
  type Recommendation,
} from '@habit/shared-types';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Skeleton,
  cn,
  toast,
} from '@habit/ui';
import { FlaskConicalIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { useLocalDate } from '@/components/analytics/charts';
import { QueryError } from '@/components/status/query-error';
import { ApiError } from '@/lib/api/errors';
import {
  metricKey,
  useCreateExperiment,
  useExperimentAction,
  useExperiments,
  useUpdateExperiment,
} from '@/lib/experiments/experiments';

/**
 * Improvement experiments on `/{locale}/insights` (backlog P6-05, ADR-0059): the Experiments tab
 * (running ones with day X of N and the value so far, marked provisional; completed ones with the
 * before / during comparison, its table, the outcome and the conclusion editor; cancel with a
 * confirmation) and the dialog that starts an experiment from an accepted recommendation. All
 * numbers are the server's (`evaluateExperiment`); the words describe them and never claim why
 * a difference happened.
 */

type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;
const DATE = { day: 'numeric', month: 'short', year: 'numeric' } as const;

function useValueFormat() {
  const format = useFormatter();
  const t = useTranslations('insights.experiments');
  return (metricId: ExperimentMetricId, value: number | null): string => {
    if (value === null) return '—';
    if (metricId === 'focus.time') return t('minutesValue', { minutes: Math.round(value / 60) });
    return format.number(value, { style: 'percent', maximumFractionDigits: 0 });
  };
}

function useMetricLabel() {
  const t = useTranslations('insights.experiments.metrics');
  const tw = useTranslations('insights.weekdays');
  return (metricId: ExperimentMetricId, weekday: number | null) =>
    t(metricKey(metricId), { day: weekday === null ? '' : tw(`w${weekday as Weekday}`) });
}

function useRuleText() {
  const t = useTranslations('insights.experiments.rule');
  return (metricId: ExperimentMetricId, rule: ExperimentSuccessRule, metric: string) => {
    const seconds = metricId === 'focus.time';
    const key = `${rule.kind}_${seconds ? 'seconds' : 'share'}` as const;
    return t(key, {
      metric,
      value: rule.value,
      points: Math.round(rule.value * 100),
      minutes: Math.round(rule.value / 60),
    });
  };
}

function useSubjectHeading() {
  const t = useTranslations('insights.experiments.subjects');
  return (subject: Experiment['subject']) =>
    subject.kind === 'habit' ? (subject.name ?? t('habitGone')) : t(subject.kind);
}

function errorToast(error: unknown, t: ReturnType<typeof useTranslations<'insights.experiments'>>) {
  const reason =
    error instanceof ApiError
      ? (error.details as { reason?: string } | undefined)?.reason
      : undefined;
  if (reason === 'active_limit') toast({ variant: 'error', title: t('toasts.limit') });
  else if (
    error instanceof ApiError &&
    (error.code === 'VERSION_CONFLICT' || error.code === 'CONFLICT')
  )
    toast({ variant: 'error', title: t('toasts.conflict') });
  else toast({ variant: 'error', title: t('toasts.failed') });
}

// ── the tab ──────────────────────────────────────────────────────────────────────────────────

export function ExperimentsPanel() {
  const t = useTranslations('insights.experiments');
  const list = useExperiments();
  if (list.isError) return <QueryError error={list.error} onRetry={() => void list.refetch()} />;
  if (!list.data) {
    return (
      <div aria-busy="true" className="flex flex-col gap-4" data-experiments-loading="">
        <p className="sr-only" role="status">
          {t('loading')}
        </p>
        {[0, 1].map((n) => (
          <Skeleton key={n} className="h-44 w-full rounded-lg" />
        ))}
      </div>
    );
  }
  const { data, calendar } = list.data;
  if (data.length === 0) {
    return (
      <EmptyState
        data-experiments-empty=""
        icon={<FlaskConicalIcon />}
        title={t('empty.title')}
        description={t('empty.body')}
      />
    );
  }
  return (
    <div className="flex flex-col gap-4" data-experiments="">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium text-text-primary">
          {t('count', { count: data.length })}
        </p>
        <p className="text-sm text-text-secondary">{t('intro')}</p>
      </div>
      <ul className="grid gap-4 lg:grid-cols-2">
        {data.map((experiment) => (
          <li
            key={experiment.id}
            className="min-w-0"
            data-experiment-id={experiment.id}
            data-experiment-phase={experiment.phase}
          >
            <ExperimentCard experiment={experiment} calendar={calendar} />
          </li>
        ))}
      </ul>
    </div>
  );
}

const PHASE_TONE: Record<Experiment['phase'], string> = {
  planned: 'bg-surface-secondary text-text-secondary',
  running: 'bg-accent/15 text-text-primary',
  awaiting_evaluation: 'bg-surface-secondary text-text-primary',
  completed: 'bg-surface-secondary text-text-primary',
  cancelled: 'bg-surface-secondary text-text-secondary',
};

function ExperimentCard({
  experiment: e,
  calendar,
}: {
  experiment: Experiment;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('insights.experiments');
  const titleId = useId();
  const localDate = useLocalDate(calendar);
  const metricLabel = useMetricLabel();
  const ruleText = useRuleText();
  const heading = useSubjectHeading();
  const action = useExperimentAction();
  const [cancelling, setCancelling] = useState(false);
  const metric = metricLabel(e.metricId, e.subject.weekday);
  const range = (r: { from: string; to: string }) => ({
    from: localDate(r.from, DATE),
    to: localDate(r.to, DATE),
  });

  async function evaluate() {
    try {
      await action.mutateAsync({ experiment: e, action: 'evaluate' });
      toast({ variant: 'success', title: t('toasts.evaluated') });
    } catch (error) {
      errorToast(error, t);
    }
  }

  return (
    <article
      aria-labelledby={titleId}
      className="flex h-full flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      data-experiment=""
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={titleId} className="break-words text-base font-semibold text-text-primary">
            {heading(e.subject)}
          </h2>
          <p className="text-sm text-text-secondary">{metric}</p>
        </div>
        <span
          className={cn('rounded-full px-3 py-1 text-xs font-medium', PHASE_TONE[e.phase])}
          data-experiment-phase-badge={e.phase}
        >
          {t(`phase.${e.phase}`)}
        </span>
      </header>
      <dl className="flex flex-col gap-1 text-sm text-text-secondary">
        <div>
          <dt className="sr-only">{t('start.hypothesisLabel')}</dt>
          <dd className="break-words">{t('lines.hypothesis', { text: e.hypothesis })}</dd>
        </div>
        <div>
          <dt className="sr-only">{t('start.changeLabel')}</dt>
          <dd className="break-words">{t('lines.change', { text: e.change })}</dd>
        </div>
        <div>
          <dt className="sr-only">{t('start.measureLabel')}</dt>
          <dd data-experiment-rule="">
            {t('lines.rule', { rule: ruleText(e.metricId, e.successRule, metric) })}
          </dd>
        </div>
        <div>
          <dt className="sr-only">{t('result.during')}</dt>
          <dd>{t('lines.window', range(e.window))}</dd>
        </div>
        <div>
          <dt className="sr-only">{t('result.before')}</dt>
          <dd>{t('lines.baseline', range(e.baseline))}</dd>
        </div>
      </dl>

      {e.phase === 'running' && e.progress && <Progress experiment={e} />}
      {e.phase === 'planned' && (
        <p className="text-sm text-text-primary">
          {t('lines.startsOn', { start: localDate(e.window.from, DATE) })}
        </p>
      )}
      {e.phase === 'awaiting_evaluation' && (
        <div className="flex flex-col gap-2 rounded-md bg-surface-secondary px-3 py-2 text-sm">
          <p>{t('awaiting')}</p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 self-start"
            disabled={action.isPending}
            onClick={() => void evaluate()}
            data-experiment-action="evaluate"
          >
            {t('evaluateNow')}
          </Button>
        </div>
      )}
      {e.phase === 'completed' && e.evaluation && (
        <Results experiment={e} evaluation={e.evaluation} metric={metric} calendar={calendar} />
      )}
      {e.phase === 'completed' && <Conclusion experiment={e} />}

      {(e.phase === 'planned' || e.phase === 'running') && (
        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => setCancelling(true)}
            data-experiment-action="cancel"
          >
            {t('cancel.action')}
          </Button>
        </div>
      )}
      <CancelDialog
        open={cancelling}
        pending={action.isPending}
        onOpenChange={setCancelling}
        onConfirm={async () => {
          try {
            await action.mutateAsync({ experiment: e, action: 'cancel' });
            toast({ variant: 'success', title: t('toasts.cancelled') });
            setCancelling(false);
          } catch (error) {
            errorToast(error, t);
          }
        }}
      />
    </article>
  );
}

function Progress({ experiment: e }: { experiment: Experiment }) {
  const t = useTranslations('insights.experiments');
  const value = useValueFormat();
  const p = e.progress!;
  const share = Math.min(1, p.day / p.of);
  return (
    <div
      className="flex flex-col gap-2 rounded-md bg-surface-secondary px-3 py-2 text-sm"
      data-experiment-progress=""
      data-progress-day={p.day}
      data-progress-of={p.of}
    >
      <p className="font-medium text-text-primary">{t('progress.day', { day: p.day, of: p.of })}</p>
      <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-border">
        <div className="h-full rounded-full bg-accent" style={{ inlineSize: `${share * 100}%` }} />
      </div>
      <p data-experiment-so-far="">
        {p.soFar.value === null
          ? t('progress.none')
          : t('progress.soFar', { value: value(e.metricId, p.soFar.value) })}
      </p>
      <p className="text-xs text-text-secondary">{t('progress.provisional')}</p>
    </div>
  );
}

const OUTCOME_TONE: Record<ExperimentEvaluation['outcome'], string> = {
  helped: 'border-accent bg-accent/15',
  no_change: 'border-border-strong bg-surface-secondary',
  unclear: 'border-border bg-surface-secondary',
};

function Results({
  experiment: e,
  evaluation: ev,
  metric,
  calendar,
}: {
  experiment: Experiment;
  evaluation: ExperimentEvaluation;
  metric: string;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('insights.experiments');
  const format = useFormatter();
  const value = useValueFormat();
  const localDate = useLocalDate(calendar);
  const before = value(e.metricId, ev.baseline.value);
  const during = value(e.metricId, ev.result.value);
  const scale =
    e.metricId === 'focus.time'
      ? Math.max(ev.baseline.value ?? 0, ev.result.value ?? 0, ev.target ?? 0, 1)
      : 1;
  const bar = (side: ExperimentSide) => Math.max(0, Math.min(1, (side.value ?? 0) / scale)) * 100;
  const delta =
    ev.delta === null
      ? '—'
      : e.metricId === 'focus.time'
        ? t('minutesValue', { minutes: Math.round(ev.delta / 60) })
        : format.number(ev.delta, {
            style: 'percent',
            maximumFractionDigits: 0,
            signDisplay: 'exceptZero',
          });
  const rangeText = (side: ExperimentSide) =>
    `${localDate(side.range.from, DATE)} – ${localDate(side.range.to, DATE)}`;
  return (
    <section className="flex flex-col gap-3" data-experiment-results="" data-outcome={ev.outcome}>
      <p
        className={cn(
          'self-start rounded-full border px-3 py-1 text-sm font-semibold',
          OUTCOME_TONE[ev.outcome],
        )}
        data-experiment-outcome={ev.outcome}
      >
        {t(`outcome.${ev.outcome}`)}
      </p>
      <p className="text-sm text-text-primary">
        {ev.baseline.value === null || ev.result.value === null
          ? t('result.noValue')
          : t('result.line', { metric, result: during, baseline: before })}
      </p>
      {ev.unclearReason && (
        <p className="text-sm text-text-secondary">
          {t(`result.unclear.${ev.unclearReason}`, { min: ev.minSamples })}
        </p>
      )}
      <figure
        role="img"
        aria-label={t('result.chartLabel', { baseline: before, result: during })}
        className="flex flex-col gap-2"
        data-experiment-chart=""
      >
        {(
          [
            ['before', ev.baseline, before],
            ['during', ev.result, during],
          ] as const
        ).map(([key, side, text]) => (
          <div
            key={key}
            className="grid grid-cols-[6rem_1fr_auto] items-center gap-2 text-sm"
            aria-hidden="true"
          >
            <span className="truncate text-text-secondary">{t(`result.${key}`)}</span>
            <span className="h-3 overflow-hidden rounded-full bg-border">
              <span
                className={cn(
                  'block h-full rounded-full',
                  key === 'during' ? 'bg-accent' : 'bg-text-secondary',
                )}
                style={{ inlineSize: `${bar(side)}%` }}
              />
            </span>
            <span className="tabular-nums text-text-primary" data-experiment-value={key}>
              {text}
            </span>
          </div>
        ))}
      </figure>
      <div className="overflow-x-auto">
        <table className="w-full text-start text-sm" data-experiment-table="">
          <caption className="mb-1 text-start text-xs text-text-secondary">
            {t('result.caption')}
          </caption>
          <thead>
            <tr className="border-b border-border">
              <th scope="col" className="py-1 pe-2 text-start font-medium">
                {t('result.item')}
              </th>
              <th scope="col" className="py-1 pe-2 text-start font-medium">
                {t('result.before')}
              </th>
              <th scope="col" className="py-1 text-start font-medium">
                {t('result.during')}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-border">
              <th scope="row" className="py-1 pe-2 text-start font-normal text-text-secondary">
                {t('result.value')}
              </th>
              <td className="py-1 pe-2 tabular-nums">{before}</td>
              <td className="py-1 tabular-nums">{during}</td>
            </tr>
            <tr className="border-b border-border">
              <th scope="row" className="py-1 pe-2 text-start font-normal text-text-secondary">
                {t('result.samples')}
              </th>
              <td className="py-1 pe-2 tabular-nums">{format.number(ev.baseline.sampleSize)}</td>
              <td className="py-1 tabular-nums">{format.number(ev.result.sampleSize)}</td>
            </tr>
            <tr className="border-b border-border">
              <th scope="row" className="py-1 pe-2 text-start font-normal text-text-secondary">
                {t('result.dates')}
              </th>
              <td className="py-1 pe-2">{rangeText(ev.baseline)}</td>
              <td className="py-1">{rangeText(ev.result)}</td>
            </tr>
            <tr className="border-b border-border">
              <th scope="row" className="py-1 pe-2 text-start font-normal text-text-secondary">
                {t('result.target')}
              </th>
              <td className="py-1 pe-2">—</td>
              <td className="py-1 tabular-nums">{value(e.metricId, ev.target)}</td>
            </tr>
            <tr>
              <th scope="row" className="py-1 pe-2 text-start font-normal text-text-secondary">
                {t('result.delta')}
              </th>
              <td className="py-1 pe-2">—</td>
              <td className="py-1 tabular-nums">{delta}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-text-secondary">{t('result.disclaimer')}</p>
    </section>
  );
}

function Conclusion({ experiment: e }: { experiment: Experiment }) {
  const t = useTranslations('insights.experiments');
  const id = useId();
  const update = useUpdateExperiment();
  const [text, setText] = useState(e.conclusion ?? '');
  const dirty = text.trim() !== (e.conclusion ?? '');
  const save = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await update.mutateAsync({ experiment: e, conclusion: text.trim() === '' ? null : text });
      toast({ variant: 'success', title: t('toasts.saved') });
    } catch (error) {
      errorToast(error, t);
    }
  };
  return (
    <form onSubmit={(event) => void save(event)} className="flex flex-col gap-1" noValidate>
      <label htmlFor={`${id}-conclusion`} className="text-sm font-medium text-text-primary">
        {t('conclusion.label')}
      </label>
      <textarea
        id={`${id}-conclusion`}
        value={text}
        maxLength={EXPERIMENT_LIMITS.conclusionMaxLength}
        onChange={(event) => setText(event.target.value)}
        aria-describedby={`${id}-conclusion-hint`}
        className="min-h-20 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50"
        data-experiment-conclusion=""
      />
      <p id={`${id}-conclusion-hint`} className="text-xs text-text-secondary">
        {t('conclusion.hint', { max: EXPERIMENT_LIMITS.conclusionMaxLength })}
      </p>
      <Button
        type="submit"
        variant="outline"
        className="min-h-11 self-start"
        disabled={!dirty || update.isPending}
        data-experiment-action="save-conclusion"
      >
        {t('conclusion.save')}
      </Button>
    </form>
  );
}

function CancelDialog({
  open,
  pending,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const t = useTranslations('insights.experiments.cancel');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t('close')} data-experiment-cancel-dialog="">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {t('keep')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="danger"
            className="min-h-11"
            disabled={pending}
            onClick={onConfirm}
            data-experiment-cancel-confirm=""
          >
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── starting one from a recommendation ───────────────────────────────────────────────────────

export function StartExperimentDialog({
  recommendation,
  onOpenChange,
  onStarted,
  onCloseAutoFocus,
}: {
  recommendation: Recommendation | null;
  onOpenChange: (open: boolean) => void;
  onStarted: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('insights.experiments.start');
  return (
    <Dialog open={recommendation !== null} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('close')}
        onCloseAutoFocus={onCloseAutoFocus}
        data-experiment-start=""
      >
        {recommendation && <StartForm recommendation={recommendation} onStarted={onStarted} />}
      </DialogContent>
    </Dialog>
  );
}

function StartForm({
  recommendation: rec,
  onStarted,
}: {
  recommendation: Recommendation;
  onStarted: () => void;
}) {
  const t = useTranslations('insights.experiments.start');
  const te = useTranslations('insights.experiments');
  const ti = useTranslations('insights');
  const id = useId();
  const list = useExperiments();
  const create = useCreateExperiment();
  const metricLabel = useMetricLabel();
  const ruleText = useRuleText();
  const plan = experimentPlanFromInsight(rec.insight);
  const insight = rec.insight;
  const weekday =
    typeof insight.action.params.weekday === 'number' ? insight.action.params.weekday : null;
  const [hypothesis, setHypothesis] = useState(() =>
    ti(`types.${insight.type}.action`, {
      ...insight.action.params,
      day: weekday === null ? '' : ti(`weekdays.w${weekday as Weekday}`),
    }),
  );
  const [change, setChange] = useState('');
  const [duration, setDuration] = useState<ExperimentDuration>(plan.durationDays);
  const metric = metricLabel(plan.metricId, plan.subject.weekday);
  const today = list.data?.today;
  const ready = today !== undefined && hypothesis.trim() !== '' && change.trim() !== '';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    try {
      await create.mutateAsync({
        recommendationId: rec.id,
        hypothesis,
        change,
        metricId: plan.metricId,
        subject: plan.subject,
        startDate: today,
        durationDays: duration,
        successRule: plan.successRule,
      });
      toast({ variant: 'success', title: te('toasts.started') });
      onStarted();
    } catch (error) {
      errorToast(error, te);
    }
  };

  const area =
    'min-h-20 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50';
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogDescription>{t('description')}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-hypothesis`} className="text-sm font-medium text-text-primary">
          {t('hypothesisLabel')}
        </label>
        <textarea
          id={`${id}-hypothesis`}
          value={hypothesis}
          maxLength={EXPERIMENT_LIMITS.hypothesisMaxLength}
          onChange={(event) => setHypothesis(event.target.value)}
          className={area}
          data-experiment-hypothesis=""
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-change`} className="text-sm font-medium text-text-primary">
          {t('changeLabel')}
        </label>
        <textarea
          id={`${id}-change`}
          value={change}
          maxLength={EXPERIMENT_LIMITS.changeMaxLength}
          onChange={(event) => setChange(event.target.value)}
          aria-describedby={`${id}-change-hint`}
          className={area}
          data-experiment-change=""
        />
        <p id={`${id}-change-hint`} className="text-xs text-text-secondary">
          {t('changeHint')} {t('textHint', { max: EXPERIMENT_LIMITS.changeMaxLength })}
        </p>
      </div>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-sm font-medium text-text-primary">
          {t('durationLegend')}
        </legend>
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
          {EXPERIMENT_DURATIONS.map((days) => (
            <label
              key={days}
              className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-surface-secondary"
            >
              <input
                type="radio"
                name={`${id}-duration`}
                className="size-5 accent-accent"
                checked={duration === days}
                onChange={() => setDuration(days)}
                data-experiment-duration={days}
              />
              <span>{t('duration', { days })}</span>
            </label>
          ))}
        </div>
        <p className="text-xs text-text-secondary">{t('startsToday')}</p>
      </fieldset>
      <div className="flex flex-col gap-1 rounded-md bg-surface-secondary px-3 py-2 text-sm">
        <p className="font-medium text-text-primary">{t('measureLabel')}</p>
        <p data-experiment-start-rule="">{ruleText(plan.metricId, plan.successRule, metric)}</p>
      </div>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" className="min-h-11">
            {t('cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          className="min-h-11"
          disabled={!ready || create.isPending}
          data-experiment-submit=""
        >
          {t('submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}
