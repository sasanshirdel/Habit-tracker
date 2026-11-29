'use client';

import { localDateAt } from '@habit/habit-engine';
import {
  GOAL_LIST_STATES,
  GOAL_SORTS,
  GOAL_STATUSES,
  GOAL_TYPES,
  type Goal,
  type GoalListState,
  type GoalSort,
  type GoalStatus,
  type GoalType,
} from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { Alert, Button, EmptyState, Label, NativeSelect, Skeleton, toast } from '@habit/ui';
import { ArchiveRestoreIcon, CalendarIcon, PlusIcon, TargetIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import { daysUntil } from '@/lib/goals/goal-form';
import {
  DEFAULT_GOAL_FILTERS,
  useGoalLifecycle,
  useGoals,
  type GoalFilters,
} from '@/lib/goals/queries';
import { longDate } from '@/lib/habits/format';
import { useHabitCategories } from '@/lib/habits/queries';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { GoalPriorityBadge, GoalStatusBadge } from './goal-badges';
import { GoalDialog, type GoalDialogState } from './goal-dialog';

/**
 * The goals list (backlog P4-01, ADR-0039): active, archived or recently deleted goals, filtered
 * by status, type and category and sorted by priority, target date or newest; each card links to
 * the goal's page. New goals open the create dialog; deleted goals can be undeleted here. Every
 * value comes from the API after the `AuthGate` (ADR-0020).
 */
export function GoalsView() {
  const t = useTranslations('goals');
  const prefs = usePreferences();
  const categories = useHabitCategories();
  const [filters, setFilters] = useState<GoalFilters>(DEFAULT_GOAL_FILTERS);
  const [dialog, setDialog] = useState<GoalDialogState>(null);
  const goals = useGoals(filters);

  if (prefs.isError) return <QueryError error={prefs.error} onRetry={() => void prefs.refetch()} />;
  const timeZone = prefs.data?.timezone ?? 'UTC';
  const calendar: CalendarSystem = prefs.data?.calendar ?? 'gregorian';
  const today = localDateAt(new Date(), timeZone);
  const filtered = filters.status !== null || filters.type !== null || filters.categoryId !== null;

  return (
    <div className="flex flex-col gap-4" data-goals-view="">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <FilterBar filters={filters} onChange={setFilters} categories={categories.data ?? []} />
        <Button onClick={() => setDialog({ mode: 'create' })} className="min-h-11" data-new-goal="">
          <PlusIcon aria-hidden="true" />
          {t('newGoal')}
        </Button>
      </div>

      {goals.isError ? (
        <QueryError error={goals.error} onRetry={() => void goals.refetch()} />
      ) : goals.isPending || prefs.isPending ? (
        <div className="grid gap-3 md:grid-cols-2" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : goals.data.data.length === 0 ? (
        <Empty
          state={filters.state}
          filtered={filtered}
          onCreate={() => setDialog({ mode: 'create' })}
          onClear={() => setFilters({ ...DEFAULT_GOAL_FILTERS, state: filters.state })}
        />
      ) : (
        <>
          {goals.data.truncated ? (
            <Alert tone="info">{t('truncated', { count: goals.data.data.length })}</Alert>
          ) : null}
          <ul className="grid gap-3 md:grid-cols-2" data-goal-list={filters.state}>
            {goals.data.data.map((goal) => (
              <li key={goal.id}>
                <GoalCard
                  goal={goal}
                  today={today}
                  calendar={calendar}
                  categoryName={
                    categories.data?.find((c) => c.id === goal.categoryId)?.name ?? null
                  }
                />
              </li>
            ))}
          </ul>
        </>
      )}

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

function FilterBar({
  filters,
  onChange,
  categories,
}: {
  filters: GoalFilters;
  onChange: (next: GoalFilters) => void;
  categories: readonly { id: string; name: string }[];
}) {
  const t = useTranslations('goals');
  const id = useId();
  const select = (
    key: string,
    label: string,
    value: string,
    options: { value: string; label: string }[],
    apply: (value: string) => GoalFilters,
  ) => (
    <div className="flex min-w-36 flex-col gap-1.5 max-sm:flex-1">
      <Label htmlFor={`${id}-${key}`} className="text-xs text-text-secondary">
        {label}
      </Label>
      <NativeSelect
        id={`${id}-${key}`}
        value={value}
        className="min-h-11 md:min-h-9"
        data-goal-filter={key}
        onChange={(event) => onChange(apply(event.target.value))}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
  const all = { value: '', label: t('filter.all') };
  return (
    <div role="group" aria-label={t('filter.label')} className="flex flex-wrap items-end gap-3">
      {select(
        'state',
        t('filter.state'),
        filters.state,
        GOAL_LIST_STATES.map((s) => ({ value: s, label: t(`states.${s}`) })),
        (v) => ({ ...filters, state: v as GoalListState }),
      )}
      {select(
        'status',
        t('filter.status'),
        filters.status ?? '',
        [all, ...GOAL_STATUSES.map((s) => ({ value: s, label: t(`statuses.${s}`) }))],
        (v) => ({ ...filters, status: (v || null) as GoalStatus | null }),
      )}
      {select(
        'type',
        t('filter.type'),
        filters.type ?? '',
        [all, ...GOAL_TYPES.map((s) => ({ value: s, label: t(`types.${s}`) }))],
        (v) => ({ ...filters, type: (v || null) as GoalType | null }),
      )}
      {select(
        'category',
        t('filter.category'),
        filters.categoryId ?? '',
        [
          all,
          { value: 'none', label: t('filter.none') },
          ...categories.map((c) => ({ value: c.id, label: c.name })),
        ],
        (v) => ({ ...filters, categoryId: v || null }),
      )}
      {select(
        'sort',
        t('filter.sort'),
        filters.sort,
        GOAL_SORTS.map((s) => ({ value: s, label: t(`sorts.${s}`) })),
        (v) => ({ ...filters, sort: v as GoalSort }),
      )}
    </div>
  );
}

function GoalCard({
  goal,
  today,
  calendar,
  categoryName,
}: {
  goal: Goal;
  today: string;
  calendar: CalendarSystem;
  categoryName: string | null;
}) {
  const t = useTranslations('goals');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const lifecycle = useGoalLifecycle();
  const deleted = goal.deletedAt !== null;
  const open = goal.status !== 'completed' && goal.status !== 'abandoned';
  const left = goal.targetDate === null ? null : daysUntil(today, goal.targetDate);
  const typeLabel =
    goal.type === 'custom' && goal.customType ? goal.customType : t(`types.${goal.type}`);

  const undelete = async () => {
    try {
      await lifecycle.mutateAsync({ goal, action: 'undelete' });
      toast({ title: t('toast.undeleted', { goal: goal.title }), variant: 'success' });
    } catch (error) {
      toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });
    }
  };

  return (
    <article
      className="flex h-full flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      data-goal-card={goal.id}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-xs text-text-secondary">
            {typeLabel}
            {categoryName ? ` · ${categoryName}` : ''}
          </p>
          <h2 className="text-base font-semibold break-words text-text-primary" dir="auto">
            {deleted ? (
              goal.title
            ) : (
              <Link
                href={`/goals/${goal.id}`}
                className="inline-flex min-h-11 items-center rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 hover:underline"
              >
                {goal.title}
              </Link>
            )}
          </h2>
        </div>
        <TargetIcon aria-hidden="true" className="mt-1 size-5 shrink-0 text-text-secondary" />
      </div>
      <div className="flex flex-wrap gap-2">
        <GoalStatusBadge status={goal.status} />
        <GoalPriorityBadge priority={goal.priority} />
      </div>
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 text-sm text-text-secondary">
        <span className="inline-flex items-center gap-1.5">
          <CalendarIcon aria-hidden="true" className="size-4" />
          {goal.targetDate === null ? (
            t('card.noTarget')
          ) : (
            <span>
              {t('card.due', { due: longDate(goal.targetDate, locale, calendar) })}
              {open && left !== null ? (
                <span className={left < 0 ? 'text-danger' : undefined}>
                  {' · '}
                  {left < 0
                    ? t('card.overdue', { count: -left })
                    : t('card.daysLeft', { count: left })}
                </span>
              ) : null}
            </span>
          )}
        </span>
        {deleted ? (
          <Button
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void undelete()}
            disabled={lifecycle.isPending}
            data-goal-undelete=""
          >
            <ArchiveRestoreIcon aria-hidden="true" />
            {t('actions.undelete')}
          </Button>
        ) : null}
      </div>
    </article>
  );
}

function Empty({
  state,
  filtered,
  onCreate,
  onClear,
}: {
  state: GoalListState;
  filtered: boolean;
  onCreate: () => void;
  onClear: () => void;
}) {
  const t = useTranslations('goals');
  if (filtered) {
    return (
      <EmptyState
        icon={<TargetIcon aria-hidden="true" />}
        title={t('empty.filteredTitle')}
        description={t('empty.filteredDescription')}
        action={
          <Button variant="outline" className="min-h-11" onClick={onClear}>
            {t('filter.clear')}
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={<TargetIcon aria-hidden="true" />}
      title={t(`empty.${state}Title`)}
      description={t(`empty.${state}Description`)}
      data-goals-empty={state}
      action={
        state === 'active' ? (
          <Button className="min-h-11" onClick={onCreate}>
            <PlusIcon aria-hidden="true" />
            {t('newGoal')}
          </Button>
        ) : undefined
      }
    />
  );
}
