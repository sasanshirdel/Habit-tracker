'use client';

import { checkSuggestionApply, type SuggestionApplyProblem } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import type {
  PlannerSuggestedBlock,
  PlannerSuggestions,
  PlannerView as Plan,
} from '@habit/shared-types';
import {
  Alert,
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  NativeSelect,
  Skeleton,
} from '@habit/ui';
import { XIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formatMinute } from '@/lib/planner/grid';
import { usePlannerSuggestions } from '@/lib/planner/queries';
import { shortDate } from '@/lib/tasks/format';
import { useDuration } from './planner-board';

const STEP = 15;

/** One proposed block as the user reviews it. */
interface Row extends PlannerSuggestedBlock {
  included: boolean;
}

export interface ConfirmedBlock {
  taskId: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
}

/**
 * "Suggest a schedule" (backlog P4-10, ADR-0048): the day's proposal from the deterministic
 * engine as preview blocks — dashed, labelled "Suggestion", each with its reasons in words. The
 * user unticks, re-times (15-minute steps) or removes items; nothing is written until "Apply N
 * blocks", and Cancel changes nothing. Edits are re-checked here with the engine's own rules
 * (UX only — the API re-checks against the current plan and refuses a stale set).
 */
export function SuggestionsDialog({
  open,
  date,
  plan,
  calendar,
  pending,
  error,
  onApply,
  onClose,
}: {
  open: boolean;
  date: string;
  plan: Plan | undefined;
  calendar: CalendarSystem;
  pending: boolean;
  /** The last apply's error, if any. */
  error: unknown;
  onApply: (date: string, blocks: ConfirmedBlock[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner.suggestions');
  const locale = useLocale() as Locale;
  const query = usePlannerSuggestions(date, open);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        closeLabel={t('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-planner-suggestions=""
      >
        <DialogHeader>
          <DialogTitle className="pe-10">
            {t('title', { day: shortDate(date, locale, calendar) })}
          </DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <QueryError error={query.error} onRetry={() => void query.refetch()} />
        ) : !query.data || query.isFetching ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : (
          <SuggestionForm
            key={query.dataUpdatedAt}
            data={query.data}
            plan={plan}
            pending={pending}
            error={error}
            onRefresh={() => void query.refetch()}
            onApply={(blocks) => onApply(date, blocks)}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SuggestionForm({
  data,
  plan,
  pending,
  error,
  onRefresh,
  onApply,
  onClose,
}: {
  data: PlannerSuggestions;
  plan: Plan | undefined;
  pending: boolean;
  error: unknown;
  onRefresh: () => void;
  onApply: (blocks: ConfirmedBlock[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner.suggestions');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const duration = useDuration();
  const [rows, setRows] = useState<Row[]>(() => data.blocks.map((b) => ({ ...b, included: true })));
  const [announcement, setAnnouncement] = useState(() =>
    t('announce.loaded', { count: data.blocks.length }),
  );
  const time = (minute: number) => formatMinute(minute, locale);

  const included = rows.filter((r) => r.included);
  const existing = (plan?.blocks ?? []).filter((b) => b.date === data.date);
  const availability = Object.fromEntries(
    (plan?.availability.days ?? []).map((d) => [
      d.weekday,
      d.startMinute === null || d.endMinute === null
        ? null
        : { startMinute: d.startMinute, endMinute: d.endMinute },
    ]),
  );
  // The same rules the API applies; `nowMinute` = the earliest start the server allowed.
  const problems: SuggestionApplyProblem[] = plan
    ? checkSuggestionApply({
        date: data.date,
        today: data.today,
        nowMinute: data.date === data.today ? (data.earliestStartMinute ?? 1440) : 0,
        availability,
        blocks: existing,
        proposals: included,
      })
    : [];
  const problemsOf = (row: Row) => {
    const index = included.indexOf(row);
    return index < 0
      ? []
      : problems.filter((p) => 'index' in p && p.index === index).map((p) => p.kind);
  };
  const dayProblems = problems.filter((p) => !('index' in p)).map((p) => p.kind);
  const canApply = included.length > 0 && problems.length === 0 && !pending;

  const window = { start: data.startMinute ?? 0, end: data.endMinute ?? 1440 };
  const startOptions = (row: Row) => {
    const values: number[] = [];
    for (let m = window.start; m + STEP <= window.end; m += STEP) values.push(m);
    if (!values.includes(row.startMinute)) values.push(row.startMinute);
    return values.sort((a, b) => a - b);
  };
  const endOptions = (row: Row) => {
    const values: number[] = [];
    for (
      let m = row.startMinute + STEP;
      m <= Math.max(window.end, row.startMinute + STEP);
      m += STEP
    ) {
      values.push(m);
    }
    if (!values.includes(row.endMinute) && row.endMinute > row.startMinute)
      values.push(row.endMinute);
    return values.sort((a, b) => a - b);
  };

  const update = (taskId: string, change: Partial<Row>) =>
    setRows((list) => list.map((r) => (r.taskId === taskId ? { ...r, ...change } : r)));

  const reasonText = (row: Pick<Row, 'reasons'>) =>
    row.reasons.length === 0
      ? t('reasons.none')
      : row.reasons.map((r) => t(`reasons.${r}`)).join(' · ');

  const conflictCode = isApiError(error) && error.code === 'SUGGESTION_CONFLICT';

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!canApply) return;
        onApply(
          included.map((r) => ({
            taskId: r.taskId,
            startMinute: r.startMinute,
            endMinute: r.endMinute,
            bufferBeforeMinutes: r.bufferBeforeMinutes,
            bufferAfterMinutes: r.bufferAfterMinutes,
          })),
        );
      }}
    >
      <p className="sr-only" role="status" aria-live="polite" data-suggestions-live="">
        {announcement}
      </p>
      <p className="text-sm text-text-secondary" data-suggestions-totals="">
        {t('totals', {
          free: duration(
            Math.max(0, data.totals.availableMinutes - data.totals.existingPlannedMinutes),
          ),
          planned: duration(data.totals.suggestedMinutes),
          after: duration(data.totals.freeMinutesAfter),
        })}
        {data.historyFactor !== null && (
          <span className="block">
            {t('history', {
              percent: new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
                style: 'percent',
              }).format(data.historyFactor),
            })}
          </span>
        )}
      </p>
      {error !== null && error !== undefined && (
        <Alert tone="danger" role="alert" data-suggestions-error="">
          <div className="flex flex-col gap-2">
            <span>{errorMessage(error)}</span>
            {conflictCode && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 self-start"
                onClick={onRefresh}
              >
                {t('refresh')}
              </Button>
            )}
          </div>
        </Alert>
      )}
      {rows.length === 0 ? (
        <p className="text-sm text-text-secondary" data-suggestions-empty="">
          {data.unfit.length > 0 ? t('emptyUnfit') : t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label={t('listLabel')}>
          {rows.map((row) => (
            <SuggestionRow
              key={row.taskId}
              row={row}
              time={time}
              reasonText={reasonText(row)}
              problems={problemsOf(row)}
              startOptions={startOptions(row)}
              endOptions={endOptions(row)}
              durationText={t(`source.${row.durationSource}`, {
                duration: duration(row.endMinute - row.startMinute),
              })}
              onToggle={(on) => {
                update(row.taskId, { included: on });
                setAnnouncement(
                  t(on ? 'announce.included' : 'announce.excluded', { title: row.title }),
                );
              }}
              onStart={(start) => {
                const length = row.endMinute - row.startMinute;
                const end = Math.min(1440, start + length);
                update(row.taskId, { startMinute: start, endMinute: end });
                setAnnouncement(
                  t('announce.moved', { title: row.title, start: time(start), end: time(end) }),
                );
              }}
              onEnd={(end) => {
                update(row.taskId, { endMinute: end });
                setAnnouncement(
                  t('announce.moved', {
                    title: row.title,
                    start: time(row.startMinute),
                    end: time(end),
                  }),
                );
              }}
              onRemove={() => {
                setRows((list) => list.filter((r) => r.taskId !== row.taskId));
                setAnnouncement(t('announce.removed', { title: row.title }));
              }}
            />
          ))}
        </ul>
      )}
      {dayProblems.length > 0 && (
        <Alert tone="danger" data-suggestions-day-problem="">
          {dayProblems.map((p) => t(`problems.${p}`)).join(' ')}
        </Alert>
      )}
      {data.unfit.length > 0 && (
        <section aria-labelledby="suggestions-unfit" className="flex flex-col gap-1">
          <h3 id="suggestions-unfit" className="text-sm font-semibold text-text-primary">
            {t('unfitTitle', { count: data.unfit.length })}
          </h3>
          <ul className="flex flex-col gap-1 text-sm text-text-secondary" data-suggestions-unfit="">
            {data.unfit.map((u) => (
              <li key={u.taskId} data-suggestions-unfit-item={u.reason}>
                {t('unfitItem', {
                  title: u.title,
                  reason: t(`unfit.${u.reason}`),
                  duration: duration(u.durationMinutes),
                })}
              </li>
            ))}
          </ul>
        </section>
      )}
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={!canApply}
          aria-disabled={!canApply}
          data-suggestions-apply=""
        >
          {t('apply', { count: included.length })}
        </Button>
      </DialogFooter>
    </form>
  );
}

function SuggestionRow({
  row,
  time,
  reasonText,
  problems,
  startOptions,
  endOptions,
  durationText,
  onToggle,
  onStart,
  onEnd,
  onRemove,
}: {
  row: Row;
  time: (minute: number) => string;
  reasonText: string;
  problems: SuggestionApplyProblem['kind'][];
  startOptions: number[];
  endOptions: number[];
  durationText: string;
  onToggle: (on: boolean) => void;
  onStart: (minute: number) => void;
  onEnd: (minute: number) => void;
  onRemove: () => void;
}) {
  const t = useTranslations('planner.suggestions');
  const id = useId();
  const problemId = `${id}-problem`;
  return (
    <li
      className={cn(
        'flex flex-col gap-2 rounded-lg border-2 border-dashed p-3',
        row.included ? 'border-accent/70 bg-accent/5' : 'border-border bg-transparent opacity-70',
      )}
      data-suggestion-item={row.taskId}
      data-suggestion-included={row.included ? 'true' : 'false'}
    >
      <div className="flex items-start gap-2">
        <span className="relative flex size-11 shrink-0 items-center justify-center">
          <input
            id={`${id}-include`}
            type="checkbox"
            className="size-5 cursor-pointer accent-accent focus-visible:ring-[3px] focus-visible:ring-accent/50"
            checked={row.included}
            onChange={(event) => onToggle(event.target.checked)}
            data-suggestion-toggle=""
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <label
            htmlFor={`${id}-include`}
            className="flex min-h-11 cursor-pointer flex-wrap items-center gap-2 font-medium text-text-primary"
          >
            <span className="rounded-sm border border-dashed border-accent px-1.5 text-xs font-semibold text-accent">
              {t('badge')}
            </span>
            <span className="min-w-0 break-words" dir="auto">
              {row.title}
            </span>
            <span className="text-sm font-normal text-text-secondary">
              {t('time', { start: time(row.startMinute), end: time(row.endMinute) })}
            </span>
          </label>
          <p className="text-sm text-text-secondary" data-suggestion-reasons="">
            {t('why', { reasons: reasonText })}
          </p>
          <p className="text-xs text-text-secondary">{durationText}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 shrink-0"
          aria-label={t('remove', { title: row.title })}
          onClick={onRemove}
          data-suggestion-remove=""
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2 ps-13">
        <label className="flex flex-col gap-1 text-sm text-text-primary">
          {t('start')}
          <NativeSelect
            className="min-h-11"
            value={row.startMinute}
            disabled={!row.included}
            aria-describedby={problems.length > 0 ? problemId : undefined}
            onChange={(e) => onStart(Number(e.target.value))}
            data-suggestion-start=""
          >
            {startOptions.map((m) => (
              <option key={m} value={m}>
                {time(m)}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-1 text-sm text-text-primary">
          {t('end')}
          <NativeSelect
            className="min-h-11"
            value={row.endMinute}
            disabled={!row.included}
            aria-describedby={problems.length > 0 ? problemId : undefined}
            onChange={(e) => onEnd(Number(e.target.value))}
            data-suggestion-end=""
          >
            {endOptions.map((m) => (
              <option key={m} value={m}>
                {time(m)}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>
      {problems.length > 0 && (
        <p id={problemId} className="text-sm font-medium text-danger" data-suggestion-problem="">
          {problems.map((p) => t(`problems.${p}`)).join(' ')}
        </p>
      )}
    </li>
  );
}
