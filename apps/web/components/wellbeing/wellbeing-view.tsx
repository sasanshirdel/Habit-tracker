'use client';

import { addDays, localDateAt } from '@habit/habit-engine';
import {
  WELLBEING_LIMITS,
  WELLBEING_METRICS,
  type MoodRecord,
  type WellbeingMetric,
  type WellbeingSummary,
} from '@habit/shared-types';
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
  EmptyState,
  Label,
  Skeleton,
  cn,
  toast,
} from '@habit/ui';
import { HeartPulseIcon, SettingsIcon, Trash2Icon } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay, usePreferences } from '@/lib/account/preferences';
import { Link } from '@/lib/i18n/navigation';
import {
  useCreateMoodRecord,
  useDeleteMoodRecord,
  useMoodRecords,
  useWellbeingSettings,
  useWellbeingSummary,
} from '@/lib/wellbeing/queries';
import { DeleteAllDialog } from './delete-all-dialog';
import { ScalePicker } from './scale-picker';

type Values = Record<WellbeingMetric, number | null>;
const EMPTY: Values = { mood: null, energy: null, stress: null };
const RANGES = [7, 30] as const;
/** How many days of check-ins the recent list shows. */
const RECENT_DAYS = 30;
const TEXTAREA =
  'min-h-20 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50';

/**
 * Wellbeing (backlog P5-05, ADR-0053) on `/{locale}/wellbeing`: a quick check-in (three 1–5
 * scales and an optional note), daily averages for the last 7 or 30 days (plain SVG with a data
 * table, markers differ by shape and line style, not colour alone), the recent check-ins with
 * confirmed deletes, and "delete all". While the feature is off the page only explains how to turn
 * it on (Settings → Wellbeing); nothing is read or written.
 */
export function WellbeingView() {
  const t = useTranslations('wellbeing');
  const settings = useWellbeingSettings();
  const prefs = usePreferences();
  if (settings.isError) {
    return <QueryError error={settings.error} onRetry={() => void settings.refetch()} />;
  }
  if (!settings.data || (!prefs.isSuccess && !prefs.isError)) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (!settings.data.enabled) {
    return (
      <EmptyState
        data-wellbeing-off=""
        icon={<HeartPulseIcon />}
        title={t('off.title')}
        description={t('off.description')}
        action={
          <Button asChild className="min-h-11">
            <Link href="/settings/wellbeing">{t('off.action')}</Link>
          </Button>
        }
      />
    );
  }
  const today = localDateAt(new Date(), prefs.data?.timezone ?? 'UTC');
  return <EnabledView today={today} />;
}

function EnabledView({ today }: { today: string }) {
  const t = useTranslations('wellbeing');
  const recentRange = { from: addDays(today, -(RECENT_DAYS - 1)), to: today };
  const records = useMoodRecords(recentRange, true);
  return (
    <div className="flex flex-col gap-8" data-wellbeing-view="">
      <CheckInForm />
      <TrendChart today={today} />
      <section aria-labelledby="wellbeing-recent" className="flex flex-col gap-3">
        <h2 id="wellbeing-recent" className="text-lg font-semibold text-text-primary">
          {t('recent.title')}
        </h2>
        {records.isError ? (
          <QueryError error={records.error} onRetry={() => void records.refetch()} />
        ) : !records.data ? (
          <Skeleton className="h-24 w-full" />
        ) : records.data.data.length === 0 ? (
          <p className="text-sm text-text-secondary" data-wellbeing-recent-empty="">
            {t('recent.empty', { days: RECENT_DAYS })}
          </p>
        ) : (
          <ul className="flex flex-col gap-2" data-wellbeing-records="">
            {records.data.data.map((record) => (
              <RecordItem key={record.id} record={record} />
            ))}
          </ul>
        )}
      </section>
      <div className="flex flex-wrap gap-3 border-t border-border pt-4">
        <DeleteAllDialog label={t('confirmDeleteAll.confirm')} />
        <Button asChild variant="ghost" className="min-h-11">
          <Link href="/settings/wellbeing">
            <SettingsIcon aria-hidden="true" />
            {t('settingsLink')}
          </Link>
        </Button>
      </div>
    </div>
  );
}

function CheckInForm() {
  const t = useTranslations('wellbeing.checkIn');
  const id = useId();
  const [values, setValues] = useState<Values>(EMPTY);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const create = useCreateMoodRecord();

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    if (values.mood === null && values.energy === null && values.stress === null) {
      setError(t('needOne'));
      return;
    }
    setError(null);
    try {
      await create.mutateAsync({ ...values, note: note.trim() === '' ? null : note });
      setValues(EMPTY);
      setNote('');
      toast({ title: t('saved'), variant: 'success' });
    } catch {
      setError(t('failed'));
    }
  }

  return (
    <form
      onSubmit={(e) => void onSubmit(e)}
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4"
      data-wellbeing-check-in=""
      noValidate
    >
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-lg font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('hint')}</p>
      </div>
      {WELLBEING_METRICS.map((metric) => (
        <ScalePicker
          key={metric}
          metric={metric}
          value={values[metric]}
          onChange={(value) => {
            setValues((v) => ({ ...v, [metric]: value }));
            setError(null);
          }}
        />
      ))}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-note`}>{t('note')}</Label>
        <textarea
          id={`${id}-note`}
          dir="auto"
          className={TEXTAREA}
          value={note}
          maxLength={WELLBEING_LIMITS.noteMaxLength}
          aria-describedby={`${id}-note-hint`}
          onChange={(e) => setNote(e.target.value)}
        />
        <p id={`${id}-note-hint`} className="text-sm text-text-secondary">
          {t('noteHint', { max: WELLBEING_LIMITS.noteMaxLength })}
        </p>
      </div>
      {error ? (
        <Alert tone="danger" data-wellbeing-error="">
          {error}
        </Alert>
      ) : null}
      <Button type="submit" className="min-h-11 self-start" aria-disabled={create.isPending}>
        {create.isPending ? t('saving') : t('save')}
      </Button>
    </form>
  );
}

/** How each metric is drawn: line style and marker shape differ, so colour is never the only cue. */
const STYLE: Record<
  WellbeingMetric,
  { stroke: string; dash?: string; marker: 'circle' | 'square' | 'triangle' }
> = {
  mood: { stroke: 'stroke-accent fill-accent', marker: 'circle' },
  energy: { stroke: 'stroke-text-primary fill-text-primary', dash: '6 3', marker: 'square' },
  stress: { stroke: 'stroke-text-secondary fill-text-secondary', dash: '2 3', marker: 'triangle' },
};

function Marker({
  shape,
  x,
  y,
  className,
}: {
  shape: 'circle' | 'square' | 'triangle';
  x: number;
  y: number;
  className: string;
}) {
  if (shape === 'circle') return <circle cx={x} cy={y} r={3.5} className={className} />;
  if (shape === 'square')
    return <rect x={x - 3.5} y={y - 3.5} width={7} height={7} className={className} />;
  return (
    <path
      d={`M ${x} ${y - 4.5} L ${x + 4.5} ${y + 3.5} L ${x - 4.5} ${y + 3.5} Z`}
      className={className}
    />
  );
}

function TrendChart({ today }: { today: string }) {
  const t = useTranslations('wellbeing');
  const tc = useTranslations('wellbeing.chart');
  const [days, setDays] = useState<(typeof RANGES)[number]>(7);
  const range = { from: addDays(today, -(days - 1)), to: today };
  const summary = useWellbeingSummary(range, true);
  const id = useId();
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3"
      data-wellbeing-chart={days}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${id}-title`} className="text-lg font-semibold text-text-primary">
          {tc('title')}
        </h2>
        <div role="group" aria-label={tc('range')} className="flex gap-2">
          {RANGES.map((n) => (
            <Button
              key={n}
              type="button"
              variant={n === days ? 'primary' : 'outline'}
              aria-pressed={n === days}
              className="min-h-11"
              data-range={n}
              onClick={() => setDays(n)}
            >
              {tc('days', { days: n })}
            </Button>
          ))}
        </div>
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-text-secondary" aria-hidden="true">
        {WELLBEING_METRICS.map((metric) => (
          <li key={metric} className="flex items-center gap-1.5">
            <svg viewBox="0 0 24 10" className="h-2.5 w-6">
              <line
                x1={0}
                x2={24}
                y1={5}
                y2={5}
                className={STYLE[metric].stroke}
                strokeWidth={2}
                strokeDasharray={STYLE[metric].dash}
              />
              <Marker shape={STYLE[metric].marker} x={12} y={5} className={STYLE[metric].stroke} />
            </svg>
            {t(`metrics.${metric}`)}
          </li>
        ))}
      </ul>
      {summary.isError ? (
        <QueryError error={summary.error} onRetry={() => void summary.refetch()} />
      ) : !summary.data ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <Chart summary={summary.data} titleId={`${id}-title`} />
      )}
    </section>
  );
}

function Chart({ summary, titleId }: { summary: WellbeingSummary; titleId: string }) {
  const t = useTranslations('wellbeing');
  const tc = useTranslations('wellbeing.chart');
  const format = useFormatter();
  const locale = useLocale();
  const display = useDateDisplay();
  const id = useId();
  const dates: string[] = [];
  for (let d = summary.from; d <= summary.to; d = addDays(d, 1)) dates.push(d);
  const byDate = new Map(summary.days.map((d) => [d.date, d]));
  const rtl = locale === 'fa';
  const drawn = rtl ? [...dates].reverse() : dates;
  const label = (date: string, options: { weekday?: 'short'; day?: 'numeric'; month?: 'short' }) =>
    format.dateTime(new Date(`${date}T12:00:00Z`), {
      ...options,
      calendar: display.calendar,
      timeZone: 'UTC',
    });
  const W = 480;
  const H = 180;
  const top = 12;
  const bottom = 24;
  /** Room for the 1 / 3 / 5 scale labels at the inline start. */
  const gutter = 18;
  const plot = H - top - bottom;
  const slot = (W - gutter) / drawn.length;
  const x = (i: number) => (rtl ? 0 : gutter) + slot * i + slot / 2;
  const y = (v: number) => top + plot * (1 - (v - 1) / 4);
  const labelEvery = Math.max(1, Math.ceil(drawn.length / 8));
  const digits = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

  return (
    <figure className="flex flex-col gap-2" data-wellbeing-summary-days={summary.days.length}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full max-w-2xl"
        role="img"
        aria-labelledby={`${titleId} ${id}-desc`}
      >
        <desc id={`${id}-desc`}>{tc('summary', { count: summary.days.length })}</desc>
        {[1, 3, 5].map((v) => (
          <g key={v}>
            <line
              x1={rtl ? 0 : gutter}
              x2={rtl ? W - gutter : W}
              y1={y(v)}
              y2={y(v)}
              className="stroke-border"
              strokeWidth={1}
            />
            <text
              x={rtl ? W - 4 : 4}
              y={y(v) + 3.5}
              textAnchor={rtl ? 'end' : 'start'}
              className="fill-text-secondary text-[10px]"
            >
              {digits.format(v)}
            </text>
          </g>
        ))}
        {WELLBEING_METRICS.map((metric, m) => {
          /** Nudged sideways so equal values on one day stay visible. */
          const dx = (m - 1) * 4;
          const points = drawn
            .map((date, i) => ({ i, v: byDate.get(date)?.[metric] ?? null }))
            .filter((p): p is { i: number; v: number } => p.v !== null);
          const style = STYLE[metric];
          return (
            <g key={metric} data-series={metric} data-points={points.length}>
              {points.length > 1 ? (
                <polyline
                  points={points.map((p) => `${x(p.i) + dx},${y(p.v)}`).join(' ')}
                  fill="none"
                  className={cn(style.stroke, 'fill-none')}
                  strokeWidth={2}
                  strokeDasharray={style.dash}
                />
              ) : null}
              {points.map((p) => (
                <Marker
                  key={p.i}
                  shape={style.marker}
                  x={x(p.i) + dx}
                  y={y(p.v)}
                  className={style.stroke}
                />
              ))}
            </g>
          );
        })}
        {drawn.map((date, i) => {
          const age = rtl ? i : drawn.length - 1 - i;
          return age % labelEvery === 0 ? (
            <text
              key={date}
              x={x(i)}
              y={H - 6}
              textAnchor="middle"
              className="fill-text-secondary text-[10px]"
            >
              {drawn.length <= 7
                ? label(date, { weekday: 'short' })
                : label(date, { day: 'numeric' })}
            </text>
          ) : null;
        })}
      </svg>
      {summary.days.length === 0 ? (
        <p className="text-sm text-text-secondary">{tc('empty')}</p>
      ) : (
        <details className="text-sm">
          <summary className="flex min-h-11 cursor-pointer items-center text-xs text-text-secondary">
            {tc('showTable')}
          </summary>
          <table className="mt-2 w-full text-start text-xs" data-wellbeing-table="">
            <caption className="sr-only">{tc('tableCaption')}</caption>
            <thead>
              <tr className="text-text-secondary">
                <th scope="col" className="py-1 text-start font-medium">
                  {tc('day')}
                </th>
                {WELLBEING_METRICS.map((m) => (
                  <th key={m} scope="col" className="py-1 text-end font-medium">
                    {t(`metrics.${m}`)}
                  </th>
                ))}
                <th scope="col" className="py-1 text-end font-medium">
                  {tc('count')}
                </th>
              </tr>
            </thead>
            <tbody>
              {summary.days.map((d) => (
                <tr key={d.date} className="border-t border-border">
                  <th scope="row" className="py-1 text-start font-normal">
                    {label(d.date, { weekday: 'short', day: 'numeric', month: 'short' })}
                  </th>
                  {WELLBEING_METRICS.map((m) => (
                    <td key={m} className="py-1 text-end tabular-nums">
                      {d[m] === null ? '—' : digits.format(d[m])}
                    </td>
                  ))}
                  <td className="py-1 text-end tabular-nums">{format.number(d.count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </figure>
  );
}

function RecordItem({ record }: { record: MoodRecord }) {
  const t = useTranslations('wellbeing');
  const tc = useTranslations('wellbeing.confirmDelete');
  const format = useFormatter();
  const locale = useLocale();
  const display = useDateDisplay();
  const [open, setOpen] = useState(false);
  const remove = useDeleteMoodRecord();
  const digits = new Intl.NumberFormat(locale);
  const when = format.dateTime(new Date(record.recordedAt), {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: display.timeZone,
    calendar: display.calendar,
  });

  async function onConfirm() {
    try {
      await remove.mutateAsync(record.id);
      toast({ title: tc('done'), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: tc('failed'), variant: 'error' });
    }
  }

  return (
    <li
      className="flex items-start gap-3 rounded-lg border border-border bg-surface p-3"
      data-wellbeing-record={record.id}
    >
      <div className="flex min-w-0 grow flex-col gap-1">
        <span className="text-sm text-text-secondary">{when}</span>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-text-primary">
          {WELLBEING_METRICS.map((metric) => {
            const value = record[metric];
            if (value === null) return null;
            return (
              <li key={metric} data-metric={metric} data-value={value}>
                {t('recent.value', {
                  metric: t(`metrics.${metric}`),
                  value: digits.format(value),
                  name: t(`levels.${metric}.${value as 1 | 2 | 3 | 4 | 5}`),
                })}
              </li>
            );
          })}
        </ul>
        {record.note ? (
          <p dir="auto" className="text-sm break-words whitespace-pre-line text-text-primary">
            {record.note}
          </p>
        ) : null}
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 shrink-0"
          aria-label={t('recent.deleteLabel', { when })}
          onClick={() => setOpen(true)}
          data-wellbeing-record-delete=""
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
        <DialogContent closeLabel={tc('cancel')}>
          <DialogHeader>
            <DialogTitle>{tc('title')}</DialogTitle>
            <DialogDescription>{tc('body')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" className="min-h-11">
                {tc('cancel')}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              className="min-h-11"
              aria-disabled={remove.isPending}
              onClick={() => {
                if (!remove.isPending) void onConfirm();
              }}
            >
              {tc('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}
