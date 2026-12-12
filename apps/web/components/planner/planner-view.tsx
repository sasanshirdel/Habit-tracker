'use client';

import { addDays, localDateAt } from '@habit/habit-engine';
import type { CalendarSystem, WeekStart } from '@habit/localization';
import type { PlannerBlock, PlannerConflict, PlannerView as Plan, Task } from '@habit/shared-types';
import { Alert, Button, cn, Skeleton, toast } from '@habit/ui';
import {
  AlertTriangleIcon,
  CalendarClockIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  TimerIcon,
  PlusIcon,
  SparklesIcon,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { WeekPlanAction } from '@/components/ai/ai-planning';
import { ModuleVisible } from '@/components/system/module-visible';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { Link, usePathname, useRouter } from '@/lib/i18n/navigation';
import {
  blockLengthFor,
  parsePlannerView,
  PLANNER_VIEWS,
  weekDates,
  type PlannerViewMode,
} from '@/lib/planner/grid';
import {
  useApplySuggestions,
  useCreateBlock,
  useDeleteBlock,
  usePlanner,
  usePlannerTasks,
  useSaveAvailability,
  useUpdateBlock,
} from '@/lib/planner/queries';
import { shortDate } from '@/lib/tasks/format';
import { AvailabilityDialog } from './availability-dialog';
import { BlockDialog, type BlockDialogState, type BlockDraft } from './block-dialog';
import { PlannerBoard } from './planner-board';
import { SuggestionsDialog } from './suggestions-dialog';

const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The planner screen (backlog P4-07, ADR-0045): a day view and a week view (`?view=day|week`,
 * `?date=`) of time blocks on a quarter-hour grid, the unscheduled-task tray, available hours,
 * per-day available / planned / free minutes and the conflicts the API flags — in words, never
 * by colour alone. Phones (below `md`) always show the day view.
 */
export function PlannerView() {
  const t = useTranslations('planner');
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const errorMessage = useErrorMessage();
  const prefs = usePreferences();
  const timeZone = prefs.data?.timezone ?? 'UTC';
  const calendar: CalendarSystem = prefs.data?.calendar ?? 'gregorian';
  const weekStart: WeekStart = prefs.data?.weekStart ?? 'monday';
  const today = localDateAt(new Date(), timeZone);
  const view = parsePlannerView(params.get('view'));
  const paramDate = params.get('date');
  const date = paramDate && LOCAL_DATE.test(paramDate) ? paramDate : today;
  const week = weekDates(date, weekStart);
  const from = week[0]!;
  const to = week[6]!;
  const plan = usePlanner(from, to, prefs.isSuccess);
  const tasks = usePlannerTasks();
  const create = useCreateBlock();
  const update = useUpdateBlock();
  const remove = useDeleteBlock();
  const saveHours = useSaveAvailability();
  const applySuggestions = useApplySuggestions();
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestError, setSuggestError] = useState<unknown>(null);
  const [dialog, setDialog] = useState<BlockDialogState | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [hoursOpen, setHoursOpen] = useState(false);
  const [hoursError, setHoursError] = useState<string | null>(null);

  const navigate = (next: { view?: PlannerViewMode; date?: string }) => {
    const query = new URLSearchParams(params.toString());
    if (next.view) query.set('view', next.view);
    if (next.date) query.set('date', next.date);
    router.replace(`${pathname}?${query.toString()}`, { scroll: false });
  };

  const failed = (error: unknown) =>
    toast({
      variant: 'error',
      title:
        isApiError(error) && error.code === 'VERSION_CONFLICT'
          ? t('toast.conflict')
          : t('toast.failed'),
      description: errorMessage(error),
    });

  const onMove = (
    block: PlannerBlock,
    to: { date: string; startMinute: number; endMinute: number },
  ) => update.mutate({ block, body: to }, { onError: failed });

  const onCreate = async (
    task: Task,
    at: { date: string; startMinute: number; endMinute: number },
  ) => {
    try {
      const block = await create.mutateAsync({ kind: 'task', taskId: task.id, ...at });
      toast({ variant: 'success', title: t('toast.created', { title: task.title }) });
      return block;
    } catch (error) {
      failed(error);
      return null;
    }
  };

  const defaultSlot = (length: number) => {
    const day = plan.data?.days.find((d) => d.date === date);
    const start = day?.startMinute ?? 540;
    return { date, startMinute: start, endMinute: Math.min(1440, start + length) };
  };

  const saveDraft = (draft: BlockDraft) => {
    if (!dialog) return;
    setDialogError(null);
    const done = (title: string, key: 'created' | 'saved') => {
      toast({ variant: 'success', title: t(`toast.${key}`, { title }) });
      setDialog(null);
    };
    const onError = (error: unknown) => setDialogError(errorMessage(error));
    const common = {
      date: draft.date,
      startMinute: draft.startMinute,
      endMinute: draft.endMinute,
      bufferBeforeMinutes: draft.bufferBeforeMinutes,
      bufferAfterMinutes: draft.bufferAfterMinutes,
      notes: draft.notes,
    };
    if (dialog.mode === 'edit') {
      const block = dialog.block;
      update.mutate(
        {
          block,
          body: {
            ...common,
            kind: draft.kind,
            ...(draft.kind === 'task' ? {} : { title: draft.title.trim() }),
          },
        },
        { onSuccess: () => done(block.task?.title ?? draft.title, 'saved'), onError },
      );
    } else if (dialog.mode === 'schedule') {
      const task = dialog.task;
      create.mutate(
        { ...common, kind: 'task', taskId: task.id },
        { onSuccess: () => done(task.title, 'created'), onError },
      );
    } else {
      create.mutate(
        { ...common, kind: draft.kind, title: draft.title.trim() },
        { onSuccess: () => done(draft.title.trim(), 'created'), onError },
      );
    }
  };

  const deleteBlock = (block: PlannerBlock) =>
    remove.mutate(block, {
      onSuccess: () => {
        toast({
          variant: 'success',
          title: t('toast.deleted', { title: block.task?.title ?? block.title }),
        });
        setDialog(null);
      },
      onError: (error) => setDialogError(errorMessage(error)),
    });

  const step = view === 'day' ? 1 : 7;
  const Prev = locale === 'fa' ? ChevronRightIcon : ChevronLeftIcon;
  const Next = locale === 'fa' ? ChevronLeftIcon : ChevronRightIcon;

  return (
    <div className="flex flex-col gap-4" data-planner="" data-planner-view={view}>
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label={t('views.label')}
          className="hidden rounded-lg border border-border p-1 md:inline-flex"
        >
          {PLANNER_VIEWS.map((v) => (
            <Button
              key={v}
              type="button"
              size="sm"
              variant={v === view ? 'secondary' : 'ghost'}
              aria-pressed={v === view}
              className="min-h-11 md:min-h-9"
              onClick={() => navigate({ view: v })}
            >
              {t(`views.${v}`)}
            </Button>
          ))}
        </div>
        <div role="group" aria-label={t('nav.label')} className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label={view === 'day' ? t('nav.previousDay') : t('nav.previousWeek')}
            onClick={() => navigate({ date: addDays(date, -step) })}
          >
            <Prev aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => navigate({ date: today })}
          >
            {t('nav.today')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label={view === 'day' ? t('nav.nextDay') : t('nav.nextWeek')}
            onClick={() => navigate({ date: addDays(date, step) })}
          >
            <Next aria-hidden="true" />
          </Button>
        </div>
        <p className="text-sm font-medium text-text-primary" data-planner-range="">
          <span className={cn(view === 'week' && 'md:hidden')}>
            {shortDate(date, locale, calendar)}
          </span>
          {view === 'week' && (
            <span className="hidden md:inline">
              {t('nav.range', {
                from: shortDate(from, locale, calendar),
                to: shortDate(to, locale, calendar),
              })}
            </span>
          )}
        </p>
        <div className="ms-auto flex flex-wrap gap-2">
          <Button asChild variant="outline" className="min-h-11" data-planner-review="">
            <Link
              href={
                view === 'week'
                  ? `/reviews?kind=weekly&date=${date}`
                  : `/reviews?kind=daily&date=${date}`
              }
            >
              <ClipboardCheckIcon aria-hidden="true" />
              {view === 'week'
                ? t(from <= today && today <= to ? 'review.thisWeek' : 'review.week')
                : t(date === today ? 'review.today' : 'review.day')}
            </Link>
          </Button>
          <Button asChild variant="outline" className="min-h-11" data-planner-focus="">
            <Link href="/focus">
              <TimerIcon aria-hidden="true" />
              {t('focusTimer')}
            </Link>
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setSuggestError(null);
              setSuggestOpen(true);
            }}
            data-planner-suggest=""
          >
            <SparklesIcon aria-hidden="true" />
            {t('suggestions.button')}
          </Button>
          {view === 'week' && (
            <ModuleVisible module="ai_coach">
              <WeekPlanAction date={date} calendar={calendar} />
            </ModuleVisible>
          )}
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setHoursError(null);
              setHoursOpen(true);
            }}
          >
            <CalendarClockIcon aria-hidden="true" />
            {t('availabilityButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            onClick={() => {
              setDialogError(null);
              setDialog({ mode: 'create', ...defaultSlot(60) });
            }}
          >
            <PlusIcon aria-hidden="true" />
            {t('newBlock')}
          </Button>
        </div>
      </div>

      {plan.isError ? (
        <QueryError error={plan.error} onRetry={() => void plan.refetch()} />
      ) : !plan.data ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-96 w-full" />
        </div>
      ) : (
        <>
          <ConflictList
            plan={plan.data}
            dates={view === 'day' ? [date] : week}
            calendar={calendar}
          />
          {/* Week on tablets and desktops; phones always get the selected day (ADR-0045). */}
          {view === 'week' && (
            <div className="hidden md:block">
              <PlannerBoard
                view="week"
                dates={week}
                plan={plan.data}
                tasks={tasks.data?.data ?? []}
                calendar={calendar}
                onMove={onMove}
                onCreate={onCreate}
                onEdit={(block) => {
                  setDialogError(null);
                  setDialog({ mode: 'edit', block });
                }}
                onSchedule={(task) => {
                  setDialogError(null);
                  setDialog({ mode: 'schedule', task, ...defaultSlot(blockLengthFor(task)) });
                }}
              />
            </div>
          )}
          <div className={cn(view === 'week' && 'md:hidden')}>
            <PlannerBoard
              view="day"
              dates={[date]}
              plan={plan.data}
              tasks={tasks.data?.data ?? []}
              calendar={calendar}
              onMove={onMove}
              onCreate={onCreate}
              onEdit={(block) => {
                setDialogError(null);
                setDialog({ mode: 'edit', block });
              }}
              onSchedule={(task) => {
                setDialogError(null);
                setDialog({ mode: 'schedule', task, ...defaultSlot(blockLengthFor(task)) });
              }}
            />
          </div>
        </>
      )}

      <BlockDialog
        state={dialog}
        calendar={calendar}
        pending={create.isPending || update.isPending || remove.isPending}
        error={dialogError}
        onSave={saveDraft}
        onDelete={deleteBlock}
        onClose={() => setDialog(null)}
      />
      <SuggestionsDialog
        open={suggestOpen}
        date={date}
        plan={plan.data}
        calendar={calendar}
        pending={applySuggestions.isPending}
        error={suggestError}
        onApply={(day, blocks) => {
          setSuggestError(null);
          applySuggestions.mutate(
            { date: day, blocks },
            {
              onSuccess: (result) => {
                toast({
                  variant: 'success',
                  title: t('suggestions.applied', { count: result.blocks.length }),
                });
                setSuggestOpen(false);
              },
              onError: (error) => setSuggestError(error),
            },
          );
        }}
        onClose={() => setSuggestOpen(false)}
      />
      <AvailabilityDialog
        open={hoursOpen}
        availability={plan.data?.availability}
        weekStart={weekStart}
        pending={saveHours.isPending}
        error={hoursError}
        onSave={(days) =>
          saveHours.mutate(days, {
            onSuccess: () => {
              toast({ variant: 'success', title: t('toast.availabilitySaved') });
              setHoursOpen(false);
            },
            onError: (error) => setHoursError(errorMessage(error)),
          })
        }
        onClose={() => setHoursOpen(false)}
      />
    </div>
  );
}

/** Every conflict of the days shown, as text (the grid's badges repeat it per block). */
function ConflictList({
  plan,
  dates,
  calendar,
}: {
  plan: Plan;
  dates: readonly string[];
  calendar: CalendarSystem;
}) {
  const t = useTranslations('planner');
  const locale = useLocale() as Locale;
  const shown: PlannerConflict[] = plan.conflicts.filter((c) => dates.includes(c.date));
  const names = (c: PlannerConflict) =>
    c.blockIds
      .map((id) => plan.blocks.find((b) => b.id === id))
      .map((b) => b?.task?.title ?? b?.title ?? '')
      .join(locale === 'fa' ? '، ' : ', ');
  if (shown.length === 0) {
    return (
      <p className="text-sm text-text-secondary" data-planner-conflicts="0">
        {t('conflicts.none')}
      </p>
    );
  }
  return (
    <Alert tone="danger" data-planner-conflicts={shown.length}>
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-1 font-semibold">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {t('conflicts.title')} · {t('conflicts.count', { count: shown.length })}
        </p>
        <ul className="flex flex-col gap-0.5 text-sm">
          {shown.map((c) => (
            <li
              key={`${c.date}-${c.type}-${c.blockIds.join('+')}`}
              data-planner-conflict-item={c.type}
            >
              {t('conflicts.item', {
                day: shortDate(c.date, locale, calendar),
                type: t(`conflicts.${c.type}`),
                names: c.type === 'over_capacity' ? t('conflicts.over_capacity') : names(c),
              })}
            </li>
          ))}
        </ul>
      </div>
    </Alert>
  );
}
