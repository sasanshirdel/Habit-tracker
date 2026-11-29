'use client';

import type { GoalProgress, GoalProgressEntry, GoalProgressPoint } from '@habit/shared-types';
import { goalDateSchema, goalProgressNoteSchema } from '@habit/shared-validation';
import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  cn,
  toast,
} from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { chartLayout, parseProgressAmount } from '@/lib/goals/progress';
import { useGoalProgressWrite } from '@/lib/goals/progress-queries';
import { longDate } from '@/lib/habits/format';
import type { GoalDisplay } from './goal-milestones';

/**
 * Where a goal stands (backlog P4-02, ADR-0041): the computed summary as a progress bar. Amount
 * goals show "current of target"; goals without a target amount show the share of milestones
 * done. All numbers come from the API.
 */
export function GoalProgressSummary({
  progress,
  display,
}: {
  progress: GoalProgress;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.progress');
  const format = useFormatter();
  const { summary } = progress;
  if (summary.measure === 'none') {
    return (
      <p className="text-sm text-text-secondary" data-progress-summary="none">
        {t('noneYet')}
      </p>
    );
  }
  const percent = summary.percent ?? 0;
  return (
    <div className="flex flex-col gap-2" data-progress-summary={summary.measure}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm text-text-primary" dir="auto" data-progress-text="">
          {summary.measure === 'amount'
            ? t('amountSummary', {
                current: display.amountOf(summary.current ?? 0),
                target: display.amountOf(summary.target ?? 0),
              })
            : t('milestoneSummary', {
                done: format.number(summary.milestonesDone),
                total: format.number(summary.milestonesTotal),
              })}
        </p>
        <p
          className="text-2xl font-semibold text-text-primary tabular-nums"
          data-progress-percent={percent}
        >
          {format.number(percent / 100, 'percent')}
        </p>
      </div>
      <div
        role="progressbar"
        aria-label={t('summaryLabel')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={t('percent', { percent: format.number(percent / 100, 'percent') })}
        className="h-2 overflow-hidden rounded-full bg-surface-secondary"
      >
        <div
          className="h-full rounded-full bg-accent transition-[inline-size]"
          style={{ inlineSize: `${percent}%` }}
        />
      </div>
      {summary.reached && summary.measure === 'amount' ? (
        <p className="text-sm font-medium text-text-primary">{t('reached')}</p>
      ) : null}
      {summary.measure === 'milestones' ? (
        <p className="text-xs text-text-secondary">{t('byMilestones')}</p>
      ) : null}
    </div>
  );
}

/**
 * The cumulative progress of an amount goal as a plain SVG line (no chart dependency, like the
 * P3-09 trends), time running in the reading direction (mirrored in RTL), the target as a dashed
 * line; the same numbers as a data table for screen readers and anyone who prefers text.
 */
export function GoalProgressChart({
  series,
  target,
  display,
}: {
  series: readonly GoalProgressPoint[];
  target: number | null;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.progress.chart');
  const id = useId();
  if (series.length === 0) {
    return (
      <p className="text-sm text-text-secondary" data-progress-chart="empty">
        {t('empty')}
      </p>
    );
  }
  const W = 360;
  const H = 160;
  const PAD = 12;
  const rtl = display.locale === 'fa';
  const layout = chartLayout(series, target, W, H, PAD);
  const points = layout.points.map((p) => ({ ...p, x: rtl ? W - p.x : p.x }));
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`);
  const dateOf = (date: string) => longDate(date, display.locale, display.calendar);
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return (
    <figure className="flex flex-col gap-2" data-progress-chart="">
      <figcaption className="text-sm font-medium text-text-primary" id={`${id}-title`}>
        {t('title')}
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-labelledby={`${id}-title ${id}-desc`}
      >
        <desc id={`${id}-desc`}>{t('hint')}</desc>
        <line
          x1={PAD}
          x2={W - PAD}
          y1={layout.zeroY}
          y2={layout.zeroY}
          className="stroke-border"
          strokeWidth={1}
        />
        {layout.targetY !== null ? (
          <line
            x1={PAD}
            x2={W - PAD}
            y1={layout.targetY}
            y2={layout.targetY}
            className="stroke-text-secondary"
            strokeDasharray="4 4"
            strokeWidth={1}
            data-chart-target=""
          />
        ) : null}
        <path
          d={path.join(' ')}
          fill="none"
          className="stroke-accent"
          strokeWidth={2}
          strokeLinejoin="round"
        />
        {points.map((p) => (
          <circle
            key={p.date}
            cx={p.x}
            cy={p.y}
            r={3}
            className="fill-accent"
            data-chart-point={p.date}
          />
        ))}
      </svg>
      <div className="flex justify-between gap-2 text-xs text-text-secondary">
        <span>{dateOf(rtl ? last.date : first.date)}</span>
        {points.length > 1 ? <span>{dateOf(rtl ? first.date : last.date)}</span> : null}
      </div>
      <details className="text-sm">
        <summary className="flex min-h-11 cursor-pointer items-center text-xs text-text-secondary">
          {t('showTable')}
        </summary>
        <table className="mt-2 w-full text-start text-xs" data-progress-table="">
          <caption className="sr-only">{t('tableCaption')}</caption>
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="py-1 text-start font-medium">
                {t('date')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('total')}
              </th>
            </tr>
          </thead>
          <tbody>
            {[...series].reverse().map((p) => (
              <tr key={p.date} className="border-t border-border">
                <th scope="row" className="py-1 text-start font-normal">
                  {dateOf(p.date)}
                </th>
                <td className="py-1 text-end tabular-nums" dir="auto">
                  {display.amountOf(p.total)}
                </td>
              </tr>
            ))}
            {target !== null ? (
              <tr className="border-t border-border text-text-secondary">
                <th scope="row" className="py-1 text-start font-normal">
                  {t('target')}
                </th>
                <td className="py-1 text-end tabular-nums" dir="auto">
                  {display.amountOf(target)}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

type EntryErrors = Partial<Record<'amount' | 'date' | 'note', true>>;

/** Shared fields of the record form and the correction dialog: amount, date, note. */
function useEntryFields(initial: { amount: string; date: string }, today: string) {
  const [amount, setAmount] = useState(initial.amount);
  const [date, setDate] = useState(initial.date);
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<EntryErrors>({});
  const validate = () => {
    const next: EntryErrors = {};
    const parsed = parseProgressAmount(amount);
    if (parsed === null) next.amount = true;
    if (!goalDateSchema.safeParse(date).success || date > today) next.date = true;
    if (!goalProgressNoteSchema.safeParse(note).success) next.note = true;
    setErrors(next);
    return Object.keys(next).length > 0 ? null : { amount: parsed!, date, note };
  };
  return { amount, setAmount, date, setDate, note, setNote, errors, setErrors, validate };
}

function EntryFields({
  fields,
  display,
  idPrefix,
}: {
  fields: ReturnType<typeof useEntryFields>;
  display: GoalDisplay;
  idPrefix: string;
}) {
  const t = useTranslations('goals.progress.form');
  const invalid = (name: keyof EntryErrors) =>
    fields.errors[name]
      ? { 'aria-invalid': true as const, 'aria-describedby': `${idPrefix}-${name}-error` }
      : {};
  const errorText = (name: keyof EntryErrors) =>
    fields.errors[name] ? (
      <p id={`${idPrefix}-${name}-error`} data-slot="field-error" className="text-sm text-danger">
        {t(`errors.${name}`)}
      </p>
    ) : null;
  return (
    <>
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${idPrefix}-amount`}>{t('amount')}</Label>
          <Input
            id={`${idPrefix}-amount`}
            inputMode="decimal"
            dir="ltr"
            className="min-h-11 w-40"
            value={fields.amount}
            onChange={(e) => {
              fields.setAmount(e.target.value);
              fields.setErrors({});
            }}
            data-progress-amount=""
            {...invalid('amount')}
          />
          {errorText('amount')}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${idPrefix}-date`}>{t('date')}</Label>
          <Input
            id={`${idPrefix}-date`}
            type="date"
            dir="ltr"
            className="min-h-11 w-auto"
            max={display.today}
            value={fields.date}
            onChange={(e) => {
              fields.setDate(e.target.value);
              fields.setErrors({});
            }}
            data-progress-date=""
            {...invalid('date')}
          />
          <p className="text-xs text-text-secondary" data-progress-date-hint="">
            {goalDateSchema.safeParse(fields.date).success
              ? longDate(fields.date, display.locale, display.calendar)
              : ''}
          </p>
          {errorText('date')}
        </div>
      </div>
      <p className="text-xs text-text-secondary">
        {display.unit ? t('amountHint', { unit: display.unit }) : t('amountHintNoUnit')}
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-note`}>{t('note')}</Label>
        <Input
          id={`${idPrefix}-note`}
          dir="auto"
          className="min-h-11"
          value={fields.note}
          onChange={(e) => fields.setNote(e.target.value)}
          data-progress-note=""
          {...invalid('note')}
        />
        <p className="text-xs text-text-secondary">{t('noteHint')}</p>
        {errorText('note')}
      </div>
    </>
  );
}

/** Records progress on an amount goal (a new `record` entry). */
export function GoalProgressForm({
  goalId,
  progress,
  display,
}: {
  goalId: string;
  progress: GoalProgress;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.progress.form');
  const errorMessage = useErrorMessage();
  const id = useId();
  const write = useGoalProgressWrite(goalId);
  const fields = useEntryFields({ amount: '', date: display.today }, display.today);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = fields.validate();
    if (!value) return;
    setFormError(null);
    try {
      await write.mutateAsync({
        action: 'addEntry',
        body: {
          kind: 'record',
          amount: value.amount,
          date: value.date,
          note: value.note.trim() === '' ? null : value.note,
          expectedVersion: progress.goalVersion,
        },
      });
      fields.setAmount('');
      fields.setNote('');
      toast({ title: t('saved'), variant: 'success' });
    } catch (error) {
      setFormError(errorMessage(error));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-3 rounded-md border border-border p-3"
      aria-labelledby={`${id}-title`}
      data-progress-form=""
    >
      <h3 id={`${id}-title`} className="text-sm font-semibold text-text-primary">
        {t('title')}
      </h3>
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      <EntryFields fields={fields} display={display} idPrefix={id} />
      <Button
        type="submit"
        className="min-h-11 self-start"
        disabled={write.isPending}
        data-progress-submit=""
      >
        {write.isPending ? t('saving') : t('submit')}
      </Button>
    </form>
  );
}

/**
 * The append-only history, newest first: each entry with its kind, date (user's calendar),
 * signed amount and note. Entries that still count can be corrected or voided — both add a new
 * entry; nothing is edited or deleted.
 */
export function GoalProgressHistory({
  goalId,
  progress,
  display,
}: {
  goalId: string;
  progress: GoalProgress;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.progress.history');
  if (progress.entries.length === 0) {
    return (
      <p className="text-sm text-text-secondary" data-history-empty="">
        {t('empty')}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-text-secondary">{t('hint')}</p>
      <ol className="flex flex-col gap-2" aria-label={t('listLabel')} data-progress-history="">
        {progress.entries.map((entry) => (
          <HistoryItem
            key={entry.id}
            entry={entry}
            goalId={goalId}
            goalVersion={progress.goalVersion}
            display={display}
          />
        ))}
      </ol>
    </div>
  );
}

function HistoryItem({
  entry,
  goalId,
  goalVersion,
  display,
}: {
  entry: GoalProgressEntry;
  goalId: string;
  goalVersion: number;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.progress.history');
  const dateOf = (date: string) => longDate(date, display.locale, display.calendar);
  const signed =
    entry.amount === null
      ? null
      : `${entry.amount > 0 && entry.kind !== 'void' ? '+' : ''}${display.amountOf(entry.amount)}`;
  return (
    <li
      className={cn(
        'flex flex-wrap items-start gap-2 rounded-md border border-border p-2',
        !entry.counts && 'text-text-secondary',
      )}
      data-entry={entry.id}
      data-entry-kind={entry.kind}
      data-entry-counts={entry.counts ? 'true' : 'false'}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2 text-sm">
          {signed !== null ? (
            <span
              className={cn('font-semibold tabular-nums', !entry.counts && 'line-through')}
              dir="auto"
            >
              {signed}
            </span>
          ) : null}
          <span className="text-xs text-text-secondary">{dateOf(entry.date)}</span>
          <span className="text-xs text-text-secondary">· {t(`kinds.${entry.kind}`)}</span>
          {entry.replacedById ? (
            <span className="text-xs text-text-secondary">· {t('replaced')}</span>
          ) : null}
        </span>
        {entry.note ? (
          <span className="text-xs whitespace-pre-line break-words" dir="auto">
            {entry.note}
          </span>
        ) : null}
      </div>
      {display.readOnly || !entry.counts ? null : (
        <div className="flex gap-1">
          <ReplaceDialog
            mode="correction"
            entry={entry}
            goalId={goalId}
            goalVersion={goalVersion}
            display={display}
            label={signed ?? ''}
          />
          <ReplaceDialog
            mode="void"
            entry={entry}
            goalId={goalId}
            goalVersion={goalVersion}
            display={display}
            label={signed ?? ''}
          />
        </div>
      )}
    </li>
  );
}

function ReplaceDialog({
  mode,
  entry,
  goalId,
  goalVersion,
  display,
  label,
}: {
  mode: 'correction' | 'void';
  entry: GoalProgressEntry;
  goalId: string;
  goalVersion: number;
  display: GoalDisplay;
  label: string;
}) {
  const t = useTranslations('goals.progress.history');
  const [open, setOpen] = useState(false);
  const entryLabel = t('entryLabel', {
    amount: label,
    due: longDate(entry.date, display.locale, display.calendar),
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          className={cn('min-h-11 px-3', mode === 'void' && 'text-danger')}
          aria-label={`${mode === 'void' ? t('void') : t('correct')}: ${entryLabel}`}
          data-entry-action={mode}
        >
          {mode === 'void' ? t('void') : t('correct')}
        </Button>
      </DialogTrigger>
      {open ? (
        <DialogContent closeLabel={t('cancel')} data-entry-dialog={mode}>
          <DialogHeader>
            <DialogTitle>{mode === 'void' ? t('voidTitle') : t('correctTitle')}</DialogTitle>
            <DialogDescription>
              {entryLabel} — {mode === 'void' ? t('voidDescription') : t('correctDescription')}
            </DialogDescription>
          </DialogHeader>
          <ReplaceForm
            mode={mode}
            entry={entry}
            goalId={goalId}
            goalVersion={goalVersion}
            display={display}
            onDone={() => setOpen(false)}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function ReplaceForm({
  mode,
  entry,
  goalId,
  goalVersion,
  display,
  onDone,
}: {
  mode: 'correction' | 'void';
  entry: GoalProgressEntry;
  goalId: string;
  goalVersion: number;
  display: GoalDisplay;
  onDone: () => void;
}) {
  const t = useTranslations('goals.progress.history');
  const errorMessage = useErrorMessage();
  const id = useId();
  const write = useGoalProgressWrite(goalId);
  const fields = useEntryFields(
    { amount: entry.amount === null ? '' : String(entry.amount), date: entry.date },
    display.today,
  );
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    let body;
    if (mode === 'void') {
      body = { kind: 'void' as const, replacesId: entry.id, expectedVersion: goalVersion };
    } else {
      const value = fields.validate();
      if (!value) return;
      body = {
        kind: 'correction' as const,
        replacesId: entry.id,
        amount: value.amount,
        date: value.date,
        note: value.note.trim() === '' ? null : value.note,
        expectedVersion: goalVersion,
      };
    }
    try {
      await write.mutateAsync({ action: 'addEntry', body });
      toast({ title: mode === 'void' ? t('voided') : t('corrected'), variant: 'success' });
      onDone();
    } catch (error) {
      setFormError(errorMessage(error));
    }
  };

  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      {mode === 'correction' ? (
        <EntryFields fields={fields} display={display} idPrefix={id} />
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" className="min-h-11">
            {t('cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          variant={mode === 'void' ? 'danger' : 'primary'}
          className="min-h-11"
          disabled={write.isPending}
          data-entry-confirm={mode}
        >
          {mode === 'void' ? t('confirmVoid') : t('saveCorrection')}
        </Button>
      </DialogFooter>
    </form>
  );
}
