'use client';

import type { CalendarSystem } from '@habit/localization';
import type { AiGoalBreakdown, AiPlanDraft, AiWeekPlan } from '@habit/shared-types';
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
  Input,
  Skeleton,
  toast,
} from '@habit/ui';
import { SparklesIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { coachErrorInfo } from '@/lib/ai/coach';
import {
  useApplyPlanDraft,
  useDiscardPlanDraft,
  useGoalBreakdown,
  useWeekPlan,
} from '@/lib/ai/planning-queries';
import { useAiSettings } from '@/lib/ai/queries';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { formatMinute } from '@/lib/planner/grid';
import { shortDate } from '@/lib/tasks/format';
import { ErrorNotice } from './coach-view';

/**
 * AI goal breakdown and weekly planning (backlog P7-06, ADR-0066): "Break down with AI" on the
 * goal page and "Plan my week with AI" on the planner's week view. Each opens a review sheet of
 * the API's draft — tick or untick items, edit titles and dates (breakdown) — and nothing is
 * created until Apply; Discard drops the draft. Hidden when the deployment has no AI; when the
 * coach is off (or tasks & goals are not shared) the sheet links to Settings → AI coach instead
 * of calling the API.
 */

const CHECKBOX =
  'size-5 cursor-pointer accent-accent focus-visible:ring-[3px] focus-visible:ring-accent/50';

/** Whether the AI actions show at all, and whether they may run. */
function useAiGate(): 'hidden' | 'off' | 'on' {
  const settings = useAiSettings();
  if (!settings.data?.available) return 'hidden';
  return settings.data.enabled && settings.data.sources.tasksGoals ? 'on' : 'off';
}

function OffNotice() {
  const t = useTranslations('aiPlanning');
  return (
    <Alert tone="info" data-ai-plan-off="">
      <span className="flex flex-col items-start gap-1">
        <span>{t('off')}</span>
        <Link href="/settings/ai" className="font-medium text-accent underline">
          {t('settingsLink')}
        </Link>
      </span>
    </Alert>
  );
}

function Loading() {
  const t = useTranslations('aiPlanning');
  return (
    <div className="flex flex-col gap-2" aria-busy="true" data-ai-plan-loading="">
      <p className="text-sm text-text-secondary" role="status">
        {t('loading')}
      </p>
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

function Failure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useTranslations('aiPlanning');
  return (
    <div className="flex flex-col gap-2" data-ai-plan-error="">
      <ErrorNotice info={coachErrorInfo(error)} />
      <Button type="button" variant="outline" className="min-h-11 self-start" onClick={onRetry}>
        {t('retry')}
      </Button>
    </div>
  );
}

/** Toast of a finished apply (or of a draft that could not be applied). */
function useAppliedToast() {
  const t = useTranslations('aiPlanning');
  return (draft: AiPlanDraft) => {
    if (draft.status !== 'applied' || !draft.result) {
      toast({ variant: 'error', title: t('applyFailed') });
      return;
    }
    const r = draft.result;
    toast({
      variant: 'success',
      title: t('applied', { count: r.milestones + r.tasks + r.blocks }),
      ...(r.skipped > 0 ? { description: t('skipped', { count: r.skipped }) } : {}),
    });
  };
}

// ── Goal breakdown ──────────────────────────────────────────────────────────────────────────────

interface ItemRow {
  key: string;
  title: string;
  date: string;
  included: boolean;
  estimatedMinutes?: number | null;
}
interface MilestoneRow extends ItemRow {
  tasks: ItemRow[];
}

export function GoalBreakdownAction({
  goalId,
  calendar,
  disabled,
}: {
  goalId: string;
  calendar: CalendarSystem;
  disabled?: boolean;
}) {
  const t = useTranslations('aiPlanning');
  const locale = useLocale() as Locale;
  const gate = useAiGate();
  const [open, setOpen] = useState(false);
  const propose = useGoalBreakdown(goalId);
  const discard = useDiscardPlanDraft();
  if (gate === 'hidden') return null;

  const start = () => {
    setOpen(true);
    if (gate === 'on') propose.mutate({ locale });
  };
  const close = () => {
    const draft = propose.data;
    if (draft && draft.status === 'proposed') discard.mutate(draft.id);
    propose.reset();
    setOpen(false);
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        disabled={disabled}
        onClick={start}
        data-goal-ai-breakdown=""
      >
        <SparklesIcon aria-hidden="true" />
        {t('breakdown.button')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
          data-ai-breakdown-sheet=""
        >
          <DialogHeader>
            <DialogTitle className="pe-10">{t('breakdown.title')}</DialogTitle>
            <DialogDescription>{t('breakdown.description')}</DialogDescription>
          </DialogHeader>
          {gate === 'off' ? (
            <OffNotice />
          ) : propose.isError ? (
            <Failure error={propose.error} onRetry={() => propose.mutate({ locale })} />
          ) : !propose.data ? (
            <Loading />
          ) : (
            <BreakdownForm
              key={propose.data.id}
              draft={propose.data}
              breakdown={propose.data.breakdown!}
              calendar={calendar}
              onDone={() => {
                propose.reset();
                setOpen(false);
              }}
              onDiscard={close}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function BreakdownForm({
  draft,
  breakdown,
  calendar,
  onDone,
  onDiscard,
}: {
  draft: AiPlanDraft;
  breakdown: AiGoalBreakdown;
  calendar: CalendarSystem;
  onDone: () => void;
  onDiscard: () => void;
}) {
  const t = useTranslations('aiPlanning');
  const apply = useApplyPlanDraft();
  const appliedToast = useAppliedToast();
  const [rows, setRows] = useState<MilestoneRow[]>(() =>
    breakdown.milestones.map((m) => ({
      key: m.key,
      title: m.title,
      date: m.targetDate ?? '',
      included: true,
      tasks: m.tasks.map((task) => ({
        key: task.key,
        title: task.title,
        date: task.dueDate ?? '',
        included: true,
        estimatedMinutes: task.estimatedMinutes,
      })),
    })),
  );
  const [error, setError] = useState<unknown>(null);
  const kept = rows.flatMap((m) => [m, ...m.tasks]).filter((r) => r.included);
  const blank = kept.some((r) => r.title.trim() === '');
  const canApply = kept.length > 0 && !blank && !apply.isPending;

  const edit = (key: string, change: Partial<ItemRow>) =>
    setRows((list) =>
      list.map((m) =>
        m.key === key
          ? { ...m, ...change }
          : { ...m, tasks: m.tasks.map((r) => (r.key === key ? { ...r, ...change } : r)) },
      ),
    );

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!canApply) return;
        setError(null);
        apply.mutate(
          {
            id: draft.id,
            items: kept.map((r) => ({ key: r.key, title: r.title.trim(), date: r.date || null })),
          },
          {
            onSuccess: (result) => {
              appliedToast(result);
              onDone();
            },
            onError: setError,
          },
        );
      }}
    >
      {error !== null && <ErrorNotice info={coachErrorInfo(error)} />}
      <ol className="flex flex-col gap-4" aria-label={t('breakdown.listLabel')}>
        {rows.map((m) => (
          <li
            key={m.key}
            className="flex flex-col gap-2 rounded-lg border border-border p-3"
            data-ai-breakdown-milestone={m.key}
          >
            <ItemEditor row={m} kind="milestone" calendar={calendar} onChange={edit} />
            {m.tasks.length > 0 && (
              <ul className="flex flex-col gap-2 border-s-2 border-border ps-3 sm:ms-11">
                {m.tasks.map((task) => (
                  <li key={task.key} data-ai-breakdown-task={task.key}>
                    <ItemEditor row={task} kind="task" calendar={calendar} onChange={edit} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={onDiscard}
          data-ai-plan-discard=""
        >
          {t('discard')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={!canApply}
          aria-disabled={!canApply}
          data-ai-plan-apply=""
        >
          {t('breakdown.apply', { count: kept.length })}
        </Button>
      </DialogFooter>
    </form>
  );
}

function ItemEditor({
  row,
  kind,
  calendar,
  onChange,
}: {
  row: ItemRow;
  kind: 'milestone' | 'task';
  calendar: CalendarSystem;
  onChange: (key: string, change: Partial<ItemRow>) => void;
}) {
  const t = useTranslations('aiPlanning.breakdown');
  const locale = useLocale() as Locale;
  const id = useId();
  return (
    <div className={cn('flex flex-col gap-1', !row.included && 'opacity-60')}>
      <div className="flex items-center gap-1">
        <span className="flex size-11 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            className={CHECKBOX}
            checked={row.included}
            aria-label={t(kind === 'milestone' ? 'includeMilestone' : 'includeTask', {
              title: row.title,
            })}
            onChange={(event) => onChange(row.key, { included: event.target.checked })}
            data-ai-plan-toggle=""
          />
        </span>
        <Input
          id={`${id}-title`}
          dir="auto"
          className={cn('min-h-11 min-w-0 flex-1', kind === 'milestone' && 'font-medium')}
          value={row.title}
          maxLength={120}
          disabled={!row.included}
          aria-label={t(kind === 'milestone' ? 'milestoneTitle' : 'taskTitle')}
          aria-invalid={row.included && row.title.trim() === '' ? true : undefined}
          onChange={(event) => onChange(row.key, { title: event.target.value })}
          data-ai-plan-title=""
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 ps-12">
        <label className="flex items-center gap-2 text-sm text-text-secondary">
          <span>{t(kind === 'milestone' ? 'targetDate' : 'dueDate')}</span>
          <Input
            type="date"
            dir="ltr"
            className="min-h-11 w-auto"
            value={row.date}
            disabled={!row.included}
            onChange={(event) => onChange(row.key, { date: event.target.value })}
            data-ai-plan-date=""
          />
        </label>
        {row.date && (
          <span className="text-xs text-text-secondary">
            {shortDate(row.date, locale, calendar)}
          </span>
        )}
        {kind === 'task' && row.estimatedMinutes ? (
          <span className="text-xs text-text-secondary">
            {t('estimate', { minutes: row.estimatedMinutes })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

// ── Weekly plan ─────────────────────────────────────────────────────────────────────────────────

export function WeekPlanAction({ date, calendar }: { date: string; calendar: CalendarSystem }) {
  const t = useTranslations('aiPlanning');
  const locale = useLocale() as Locale;
  const gate = useAiGate();
  const [open, setOpen] = useState(false);
  const propose = useWeekPlan();
  const discard = useDiscardPlanDraft();
  if (gate === 'hidden') return null;

  const start = () => {
    setOpen(true);
    if (gate === 'on') propose.mutate({ date, locale });
  };
  const close = () => {
    const draft = propose.data;
    if (draft && draft.status === 'proposed') discard.mutate(draft.id);
    propose.reset();
    setOpen(false);
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        onClick={start}
        data-planner-ai-week=""
      >
        <SparklesIcon aria-hidden="true" />
        {t('week.button')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
          data-ai-week-sheet=""
        >
          <DialogHeader>
            <DialogTitle className="pe-10">{t('week.title')}</DialogTitle>
            <DialogDescription>{t('week.description')}</DialogDescription>
          </DialogHeader>
          {gate === 'off' ? (
            <OffNotice />
          ) : propose.isError ? (
            <Failure error={propose.error} onRetry={() => propose.mutate({ date, locale })} />
          ) : !propose.data ? (
            <Loading />
          ) : (
            <WeekForm
              key={propose.data.id}
              draft={propose.data}
              plan={propose.data.weekPlan!}
              calendar={calendar}
              onDone={() => {
                propose.reset();
                setOpen(false);
              }}
              onDiscard={close}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function WeekForm({
  draft,
  plan,
  calendar,
  onDone,
  onDiscard,
}: {
  draft: AiPlanDraft;
  plan: AiWeekPlan;
  calendar: CalendarSystem;
  onDone: () => void;
  onDiscard: () => void;
}) {
  const t = useTranslations('aiPlanning');
  const tr = useTranslations('planner.suggestions');
  const locale = useLocale() as Locale;
  const apply = useApplyPlanDraft();
  const appliedToast = useAppliedToast();
  const [kept, setKept] = useState<Set<string>>(() => new Set(plan.blocks.map((b) => b.key)));
  const [error, setError] = useState<unknown>(null);
  const canApply = kept.size > 0 && !apply.isPending;
  const time = (minute: number) => formatMinute(minute, locale);

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!canApply) return;
        setError(null);
        apply.mutate(
          {
            id: draft.id,
            items: plan.blocks.filter((b) => kept.has(b.key)).map((b) => ({ key: b.key })),
          },
          {
            onSuccess: (result) => {
              appliedToast(result);
              onDone();
            },
            onError: setError,
          },
        );
      }}
    >
      <p className="text-sm text-text-secondary" data-ai-week-range="">
        {t('week.range', {
          from: shortDate(plan.weekStart, locale, calendar),
          to: shortDate(plan.weekEnd, locale, calendar),
        })}
      </p>
      {plan.source === 'deterministic' && (
        <Alert tone="info" data-ai-week-fallback={plan.fallbackReason ?? 'none'}>
          {t(`week.fallback.${plan.fallbackReason ?? 'ai_unavailable'}`)}
        </Alert>
      )}
      {error !== null && <ErrorNotice info={coachErrorInfo(error)} />}
      {plan.blocks.length === 0 ? (
        <p className="text-sm text-text-secondary" data-ai-week-empty="">
          {t('week.empty')}
        </p>
      ) : (
        <ol className="flex flex-col gap-3" aria-label={t('week.listLabel')}>
          {plan.blocks.map((block) => {
            const on = kept.has(block.key);
            return (
              <li
                key={block.key}
                className={cn(
                  'flex items-start gap-1 rounded-lg border-2 border-dashed p-2',
                  on ? 'border-accent/70 bg-accent/5' : 'border-border opacity-70',
                )}
                data-ai-week-block={block.key}
                data-ai-week-included={on ? 'true' : 'false'}
              >
                <span className="flex size-11 shrink-0 items-center justify-center">
                  <input
                    id={`ai-week-${block.key}`}
                    type="checkbox"
                    className={CHECKBOX}
                    checked={on}
                    onChange={(event) =>
                      setKept((set) => {
                        const next = new Set(set);
                        if (event.target.checked) next.add(block.key);
                        else next.delete(block.key);
                        return next;
                      })
                    }
                    data-ai-plan-toggle=""
                  />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1">
                  <label
                    htmlFor={`ai-week-${block.key}`}
                    className="flex min-h-9 cursor-pointer flex-wrap items-center gap-x-2 font-medium text-text-primary"
                  >
                    <span className="min-w-0 break-words" dir="auto">
                      {block.title}
                    </span>
                    <span className="text-sm font-normal text-text-secondary">
                      {t('week.when', {
                        day: shortDate(block.date, locale, calendar),
                        start: time(block.startMinute),
                        end: time(block.endMinute),
                      })}
                    </span>
                  </label>
                  {block.rationale ? (
                    <p
                      className="text-sm break-words text-text-primary"
                      dir="auto"
                      data-ai-week-rationale=""
                    >
                      {block.rationale}
                    </p>
                  ) : null}
                  {block.reasons.length > 0 && (
                    <p className="text-xs text-text-secondary">
                      {tr('why', {
                        reasons: block.reasons.map((r) => tr(`reasons.${r}`)).join(' · '),
                      })}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {plan.unplannedTasks > 0 && (
        <p className="text-sm text-text-secondary" data-ai-week-unplanned="">
          {t('week.unplanned', { count: plan.unplannedTasks })}
        </p>
      )}
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={onDiscard}
          data-ai-plan-discard=""
        >
          {t('discard')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={!canApply}
          aria-disabled={!canApply}
          data-ai-plan-apply=""
        >
          {t('week.apply', { count: kept.size })}
        </Button>
      </DialogFooter>
    </form>
  );
}
