'use client';

import { localDateAt } from '@habit/habit-engine';
import { GOAL_STATUSES, type Goal, type GoalStatus } from '@habit/shared-types';
import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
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
  EmptyState,
  Label,
  NativeSelect,
  Skeleton,
  toast,
} from '@habit/ui';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  PencilIcon,
  SearchXIcon,
  Trash2Icon,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type ReactNode } from 'react';
import { GoalBreakdownAction } from '@/components/ai/ai-planning';
import { ModuleVisible } from '@/components/system/module-visible';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import { daysUntil } from '@/lib/goals/goal-form';
import { useGoalProgress } from '@/lib/goals/progress-queries';
import { isNotFound, useGoal, useGoalLifecycle, useUpdateGoal } from '@/lib/goals/queries';
import { longDate } from '@/lib/habits/format';
import { useHabitCategories } from '@/lib/habits/queries';
import type { Locale } from '@/lib/i18n/config';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { GoalPriorityBadge, GoalPrivateBadge, GoalStatusBadge } from './goal-badges';
import { GoalDialog, type GoalDialogState } from './goal-dialog';
import { GoalLinksPanel } from './goal-links';
import { GoalMilestones, type GoalDisplay } from './goal-milestones';
import {
  GoalProgressChart,
  GoalProgressForm,
  GoalProgressHistory,
  GoalProgressSummary,
} from './goal-progress';

/**
 * The goal page (backlog P4-01, ADR-0039): title, type, priority, status (changed in place),
 * description, success criteria and measurable target, timeline in the user's calendar, category
 * and privacy; edit, archive / restore and delete (with confirmation). Since P4-02 (ADR-0041) it
 * also shows progress (summary, chart with a table, a record form), milestones and the
 * append-only history. Since P4-03 (ADR-0042) it lists the habits and tasks that contribute to it,
 * with link / unlink controls and the task completion count. Archived goals are read-only. Rendered below `AuthGate`; another user's or
 * a deleted goal answers 404 → not found.
 */
export function GoalDetailView({ goalId }: { goalId: string }) {
  const t = useTranslations('goals');
  const goal = useGoal(goalId);
  const prefs = usePreferences();
  if (goal.isError && isNotFound(goal.error)) return <NotFoundState />;
  if (goal.isError) return <QueryError error={goal.error} onRetry={() => void goal.refetch()} />;
  if (prefs.isError) return <QueryError error={prefs.error} onRetry={() => void prefs.refetch()} />;
  if (goal.isPending || prefs.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <span className="sr-only">{t('detail.loading')}</span>
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  return (
    <DetailBody goal={goal.data} calendar={prefs.data.calendar} timeZone={prefs.data.timezone} />
  );
}

function NotFoundState() {
  const t = useTranslations('goals.detail.notFound');
  return (
    <div className="flex flex-col gap-4">
      <h1 className="sr-only">{t('title')}</h1>
      <EmptyState
        icon={<SearchXIcon aria-hidden="true" />}
        title={t('title')}
        description={t('description')}
        data-goal-not-found=""
        action={
          <Button asChild className="min-h-11">
            <Link href="/goals">{t('back')}</Link>
          </Button>
        }
      />
    </div>
  );
}

function DetailBody({
  goal,
  calendar,
  timeZone,
}: {
  goal: Goal;
  calendar: CalendarSystem;
  timeZone: string;
}) {
  const t = useTranslations('goals');
  const locale = useLocale() as Locale;
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const categories = useHabitCategories();
  const update = useUpdateGoal();
  const lifecycle = useGoalLifecycle();
  const statusId = useId();
  const [dialog, setDialog] = useState<GoalDialogState>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const today = localDateAt(new Date(), timeZone);
  const archived = goal.archivedAt !== null;
  const category = categories.data?.find((c) => c.id === goal.categoryId) ?? null;
  const typeLabel =
    goal.type === 'custom' && goal.customType ? goal.customType : t(`types.${goal.type}`);
  const dateOf = (date: string) => longDate(date, locale, calendar);
  const instantOf = (iso: string) =>
    new Intl.DateTimeFormat(getIntlLocale(locale), {
      dateStyle: 'medium',
      calendar: getIntlCalendar(calendar),
      timeZone,
    }).format(new Date(iso));
  const numberOf = (value: number) =>
    new Intl.NumberFormat(getIntlLocale(locale), { maximumFractionDigits: 3 }).format(value);
  const left = goal.targetDate === null ? null : daysUntil(today, goal.targetDate);
  const display: GoalDisplay = {
    locale,
    calendar,
    today,
    unit: goal.targetUnit,
    measurable: goal.targetValue !== null,
    readOnly: archived,
    amountOf: (value) => `${numberOf(value)}${goal.targetUnit ? ` ${goal.targetUnit}` : ''}`,
  };
  const open = goal.status !== 'completed' && goal.status !== 'abandoned';

  const changeStatus = async (status: GoalStatus) => {
    try {
      await update.mutateAsync({ id: goal.id, body: { status, expectedVersion: goal.version } });
      toast({
        title: t('toast.statusChanged', { goal: goal.title, status: t(`statuses.${status}`) }),
        variant: 'success',
      });
    } catch (error) {
      toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });
    }
  };

  const run = async (action: 'archive' | 'restore' | 'delete') => {
    try {
      await lifecycle.mutateAsync({ goal, action });
      toast({ title: t(`toast.${action}d`, { goal: goal.title }), variant: 'success' });
      if (action === 'delete') router.push('/goals');
    } catch (error) {
      toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });
    }
  };

  return (
    <div className="flex flex-col gap-6" data-goal-detail={goal.id}>
      <Link
        href="/goals"
        className="inline-flex min-h-11 w-fit items-center gap-2 rounded-md text-sm text-text-secondary outline-none hover:text-text-primary focus-visible:ring-[3px] focus-visible:ring-accent/50"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
        {t('actions.back')}
      </Link>

      <header className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4 md:p-6">
        <div className="flex flex-col gap-2">
          <p className="text-sm text-text-secondary">
            {typeLabel}
            {category ? ` · ${category.name}` : ''}
          </p>
          <h1
            className="text-2xl font-semibold break-words text-text-primary md:text-3xl"
            dir="auto"
          >
            {goal.title}
          </h1>
          <div className="flex flex-wrap gap-2">
            <GoalStatusBadge status={goal.status} />
            <GoalPriorityBadge priority={goal.priority} />
            <GoalPrivateBadge />
          </div>
        </div>
        {archived ? <Alert tone="info">{t('detail.archivedNote')}</Alert> : null}
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-44 flex-col gap-1.5 max-sm:w-full">
            <Label htmlFor={statusId} className="text-xs text-text-secondary">
              {t('actions.statusLabel')}
            </Label>
            <NativeSelect
              id={statusId}
              value={goal.status}
              disabled={archived || update.isPending}
              className="min-h-11"
              data-goal-status-select=""
              onChange={(event) => void changeStatus(event.target.value as GoalStatus)}
            >
              {GOAL_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {t(`statuses.${status}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className="min-h-11"
              disabled={archived}
              onClick={() => setDialog({ mode: 'edit', goal })}
              data-goal-edit=""
            >
              <PencilIcon aria-hidden="true" />
              {t('actions.edit')}
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={lifecycle.isPending}
              onClick={() => void run(archived ? 'restore' : 'archive')}
              data-goal-archive={archived ? 'restore' : 'archive'}
            >
              {archived ? (
                <ArchiveRestoreIcon aria-hidden="true" />
              ) : (
                <ArchiveIcon aria-hidden="true" />
              )}
              {archived ? t('actions.restore') : t('actions.archive')}
            </Button>
            {archived ? null : (
              <ModuleVisible module="ai_coach">
                <GoalBreakdownAction goalId={goal.id} calendar={calendar} />
              </ModuleVisible>
            )}
            <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
              <DialogTrigger asChild>
                <Button variant="outline" className="min-h-11 text-danger" data-goal-delete="">
                  <Trash2Icon aria-hidden="true" />
                  {t('actions.delete')}
                </Button>
              </DialogTrigger>
              {confirmDelete ? (
                <DialogContent closeLabel={t('form.close')}>
                  <DialogHeader>
                    <DialogTitle>{t('delete.title', { goal: goal.title })}</DialogTitle>
                    <DialogDescription>{t('delete.description')}</DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline" className="min-h-11">
                        {t('delete.cancel')}
                      </Button>
                    </DialogClose>
                    <Button
                      variant="danger"
                      className="min-h-11"
                      data-goal-delete-confirm=""
                      onClick={() => {
                        setConfirmDelete(false);
                        void run('delete');
                      }}
                    >
                      {t('delete.confirm')}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              ) : null}
            </Dialog>
          </div>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title={t('detail.sections.about')}>
          <p className="text-sm whitespace-pre-line text-text-primary" dir="auto">
            {goal.description ?? (
              <span className="text-text-secondary">{t('detail.noDescription')}</span>
            )}
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <Item label={t('detail.fields.type')}>{typeLabel}</Item>
            <Item label={t('detail.fields.priority')}>{t(`priorities.${goal.priority}`)}</Item>
            <Item label={t('detail.fields.category')}>{category?.name ?? t('detail.none')}</Item>
            <Item label={t('detail.fields.visibility')}>{t('private')}</Item>
          </dl>
        </Section>
        <Section title={t('detail.sections.criteria')}>
          <p className="text-sm whitespace-pre-line text-text-primary" dir="auto">
            {goal.successCriteria ?? (
              <span className="text-text-secondary">{t('detail.noCriteria')}</span>
            )}
          </p>
          {goal.targetValue !== null ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <Item label={t('detail.fields.target')}>
                <span dir="auto" data-goal-target="">
                  {numberOf(goal.targetValue)}
                  {goal.targetUnit ? ` ${goal.targetUnit}` : ''}
                </span>
              </Item>
            </dl>
          ) : null}
        </Section>
        <Section title={t('detail.sections.dates')}>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <Item label={t('detail.fields.startDate')}>{dateOf(goal.startDate)}</Item>
            <Item label={t('detail.fields.targetDate')}>
              {goal.targetDate === null ? (
                t('card.noTarget')
              ) : (
                <span data-goal-target-date="">
                  {dateOf(goal.targetDate)}
                  {open && left !== null ? (
                    <span className={left < 0 ? 'text-danger' : 'text-text-secondary'}>
                      {' · '}
                      {left < 0
                        ? t('card.overdue', { count: -left })
                        : t('card.daysLeft', { count: left })}
                    </span>
                  ) : null}
                </span>
              )}
            </Item>
            {goal.completedAt ? (
              <Item label={t('detail.fields.completedAt')}>{instantOf(goal.completedAt)}</Item>
            ) : null}
            <Item label={t('detail.fields.created')}>{instantOf(goal.createdAt)}</Item>
          </dl>
        </Section>
      </div>

      <GoalLinksPanel goalId={goal.id} goalTitle={goal.title} display={display} />

      <ProgressPanel goal={goal} display={display} />

      <GoalDialog
        state={dialog}
        onClose={() => setDialog(null)}
        today={today}
        calendar={calendar}
        categories={categories.data ?? []}
      />
    </div>
  );
}

/** Progress, milestones and history of the goal (P4-02, ADR-0041), from one API answer. */
function ProgressPanel({ goal, display }: { goal: Goal; display: GoalDisplay }) {
  const t = useTranslations('goals');
  const progress = useGoalProgress(goal.id);
  if (progress.isError) {
    return <QueryError error={progress.error} onRetry={() => void progress.refetch()} />;
  }
  if (progress.isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">{t('progress.loading')}</span>
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  const view = progress.data;
  return (
    <div className="flex flex-col gap-6" data-goal-progress="">
      <div className="grid gap-6 lg:grid-cols-2">
        <Section title={t('progress.title')} data-section="progress">
          <GoalProgressSummary progress={view} display={display} />
          {view.summary.measure === 'amount' ? (
            <GoalProgressChart
              series={view.series}
              target={view.summary.target}
              display={display}
            />
          ) : null}
          {display.measurable && !display.readOnly ? (
            <GoalProgressForm goalId={goal.id} progress={view} display={display} />
          ) : null}
        </Section>
        <Section title={t('milestones.title')} data-section="milestones">
          <GoalMilestones goalId={goal.id} progress={view} display={display} />
        </Section>
      </div>
      {display.measurable || view.entries.length > 0 ? (
        <Section title={t('progress.history.title')} data-section="history">
          <GoalProgressHistory goalId={goal.id} progress={view} display={display} />
        </Section>
      ) : null}
    </div>
  );
}

function Section({
  title,
  children,
  ...rest
}: {
  title: string;
  children: ReactNode;
  'data-section'?: string;
}) {
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      {...rest}
    >
      <h2 className="text-base font-semibold text-text-primary">{title}</h2>
      {children}
    </section>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-text-secondary">{label}</dt>
      <dd className="min-w-0 break-words text-text-primary">{children}</dd>
    </>
  );
}
