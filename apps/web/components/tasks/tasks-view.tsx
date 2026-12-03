'use client';

import { localDateAt } from '@habit/habit-engine';
import {
  TASK_LIST_STATES,
  TASK_PRIORITIES,
  TASK_SORTS,
  TASK_STATUSES,
  type Task,
  type TaskListState,
  type TaskPriority,
  type TaskSort,
  type TaskStatus,
} from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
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
  EmptyState,
  Input,
  Label,
  NativeSelect,
  Skeleton,
  toast,
} from '@habit/ui';
import {
  CalendarDaysIcon,
  Grid2x2Icon,
  KanbanIcon,
  ListChecksIcon,
  ListIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { createElement, useEffect, useId, useState } from 'react';
import { OfflineSnapshotNote } from '@/components/offline/snapshot-note';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import { useGoals, DEFAULT_GOAL_FILTERS } from '@/lib/goals/queries';
import { useHabitCategories } from '@/lib/habits/queries';
import { usePathname, useRouter } from '@/lib/i18n/navigation';
import { openTasksSnapshot, withPendingTaskStatus } from '@/lib/offline/snapshot';
import { isUnreachable, useOfflineSnapshot } from '@/lib/offline/use-snapshot';
import {
  DEFAULT_TASK_FILTERS,
  hasTaskFilters,
  isDefaultTaskList,
  useClassifyTask,
  useMoveTask,
  useTaskLifecycle,
  useTaskTags,
  useTasks,
  type TaskFilters,
} from '@/lib/tasks/queries';
import { zoneFlags, type MatrixZone } from '@/lib/tasks/matrix';
import { parseTaskView, TASK_VIEWS, type TaskView } from '@/lib/tasks/views';
import { TaskBoard } from './task-board';
import { TaskMatrix } from './task-matrix';
import { TaskDialog, type TaskDialogState } from './task-dialog';
import { TaskCalendarView, TaskListView, type TaskHandlers } from './task-list';
import type { TaskMenuAction } from './task-parts';

const VIEW_ICONS = {
  list: ListIcon,
  calendar: CalendarDaysIcon,
  board: KanbanIcon,
  matrix: Grid2x2Icon,
} as const;

/** Debounce of the title search (ms). */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * The tasks screen (backlog P4-06, ADR-0043): the three views PRD §3.3 names — list, calendar
 * (agenda by due date) and board (kanban by status) — plus the Eisenhower matrix (P4-08,
 * ADR-0046), chosen with `?view=`, over one filtered and
 * sorted `GET /tasks` (top-level tasks; subtasks live in their parent's dialog). Filters: state,
 * status, priority, category, tag, goal, due range; a debounced title search; sort. Every value
 * comes from the API after the `AuthGate` (ADR-0020).
 */
export function TasksView() {
  const t = useTranslations('tasks');
  const searchParams = useSearchParams();
  const view = parseTaskView(searchParams.get('view'));
  const router = useRouter();
  const pathname = usePathname();
  const prefs = usePreferences();
  const categories = useHabitCategories();
  const tags = useTaskTags();
  const goals = useGoals(DEFAULT_GOAL_FILTERS);
  const errorMessage = useErrorMessage();
  const [filters, setFilters] = useState<TaskFilters>(DEFAULT_TASK_FILTERS);
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<TaskDialogState>(null);
  const [confirm, setConfirm] = useState<Task | null>(null);
  const tasks = useTasks(filters);
  const move = useMoveTask();
  const classify = useClassifyTask();
  const lifecycle = useTaskLifecycle();

  useEffect(() => {
    const timer = setTimeout(
      () => setFilters((current) => (current.q === search ? current : { ...current, q: search })),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [search]);

  // P8-02 (ADR-0068): the open-tasks snapshot stands in while the API cannot be reached.
  const offline = useOfflineSnapshot('tasks.open', tasks, {
    enabled: isDefaultTaskList(filters),
    toSnapshot: openTasksSnapshot,
    withPending: withPendingTaskStatus,
  });
  const prefsUnreachable = prefs.isError && isUnreachable(prefs.error) && offline !== null;
  if (prefs.isError && !prefsUnreachable) {
    return <QueryError error={prefs.error} onRetry={() => void prefs.refetch()} />;
  }
  const timeZone = prefs.data?.timezone ?? 'UTC';
  const calendar: CalendarSystem = prefs.data?.calendar ?? 'gregorian';
  const today = localDateAt(new Date(), timeZone);

  const setView = (next: TaskView) =>
    router.replace(next === 'list' ? pathname : `${pathname}?view=${next}`, { scroll: false });

  const failed = (error: unknown) =>
    toast({
      title:
        isApiError(error) && error.code === 'VERSION_CONFLICT'
          ? t('toast.conflict')
          : t('toast.actionFailed'),
      description: errorMessage(error),
      variant: 'error',
    });

  const runLifecycle = async (
    task: Task,
    action: 'archive' | 'restore' | 'delete' | 'undelete',
  ) => {
    try {
      await lifecycle.mutateAsync({ task, action });
      const key =
        action === 'archive'
          ? 'archived'
          : action === 'delete'
            ? 'deleted'
            : action === 'restore'
              ? 'restored'
              : 'undeleted';
      toast({ title: t(`toast.${key}`, { name: task.title }), variant: 'success' });
    } catch (error) {
      failed(error);
    }
  };

  const handlers: TaskHandlers = {
    onEdit: (task) => setDialog({ mode: 'edit', task }),
    onMove: (task, status) =>
      move.mutate(
        { task, status },
        {
          onSuccess: () =>
            toast({
              title: t('toast.moved', { name: task.title, status: t(`statuses.${status}`) }),
              variant: 'success',
            }),
          onError: failed,
        },
      ),
    onAction: (task: Task, action: TaskMenuAction) => {
      if (action === 'edit') setDialog({ mode: 'edit', task });
      else if (action === 'delete') setConfirm(task);
      else void runLifecycle(task, action);
    },
  };

  const onClassify = (task: Task, zone: MatrixZone) =>
    classify.mutate(
      { task, ...zoneFlags(zone) },
      {
        onSuccess: () =>
          toast({
            title: t('toast.classified', { name: task.title, zone: t(`quadrants.${zone}`) }),
            variant: 'success',
          }),
        onError: failed,
      },
    );

  const shown = offline?.data ?? tasks.data;
  const list = shown?.data ?? [];
  const filtered = hasTaskFilters(filters);

  return (
    <div className="flex flex-col gap-4" data-tasks-view={view}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label={t('views.label')}
          className="inline-flex rounded-lg border border-border p-1"
          data-view-switcher=""
        >
          {TASK_VIEWS.map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={cn(
                'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 md:min-h-9',
                view === v
                  ? 'bg-accent/15 font-semibold text-text-primary'
                  : 'text-text-secondary hover:text-text-primary',
              )}
              data-view={v}
            >
              {createElement(VIEW_ICONS[v], { 'aria-hidden': true, className: 'size-4' })}
              {/* Four views do not fit beside "New task" at 360 px: icons only on phones. */}
              <span className="max-sm:sr-only">{t(`views.${v}`)}</span>
            </button>
          ))}
        </div>
        <Button
          onClick={() => setDialog({ mode: 'create' })}
          className="min-h-11"
          data-new-task=""
          disabled={filters.state !== 'active'}
        >
          <PlusIcon aria-hidden="true" />
          {t('newTask')}
        </Button>
      </div>

      <FilterBar
        filters={filters}
        search={search}
        onSearch={setSearch}
        onChange={setFilters}
        categories={categories.data ?? []}
        tags={tags.data ?? []}
        goals={goals.data?.data ?? []}
      />

      {offline ? <OfflineSnapshotNote savedAt={offline.savedAt} /> : null}
      {tasks.isError && !offline ? (
        <QueryError error={tasks.error} onRetry={() => void tasks.refetch()} />
      ) : !offline && (tasks.isPending || prefs.isPending) ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : list.length === 0 ? (
        <Empty
          state={filters.state}
          filtered={filtered}
          onCreate={() => setDialog({ mode: 'create' })}
          onClear={() => {
            setSearch('');
            setFilters({ ...DEFAULT_TASK_FILTERS, state: filters.state, sort: filters.sort });
          }}
        />
      ) : (
        <>
          {shown?.truncated ? (
            <Alert tone="info">{t('truncated', { count: list.length })}</Alert>
          ) : null}
          {view === 'matrix' ? (
            <TaskMatrix
              tasks={list}
              today={today}
              calendar={calendar}
              readOnly={filters.state !== 'active'}
              onClassify={onClassify}
              {...handlers}
            />
          ) : view === 'board' ? (
            <TaskBoard
              tasks={list}
              today={today}
              calendar={calendar}
              readOnly={filters.state !== 'active'}
              {...handlers}
            />
          ) : view === 'calendar' ? (
            <TaskCalendarView tasks={list} today={today} calendar={calendar} {...handlers} />
          ) : (
            <TaskListView tasks={list} today={today} calendar={calendar} {...handlers} />
          )}
        </>
      )}

      <TaskDialog
        state={dialog}
        onClose={() => setDialog(null)}
        calendar={calendar}
        today={today}
        categories={categories.data ?? []}
        goals={goals.data?.data ?? []}
        tags={tags.data ?? []}
      />

      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => (open ? undefined : setConfirm(null))}
      >
        {confirm ? (
          <DialogContent closeLabel={t('form.close')} data-task-delete-dialog="">
            <DialogHeader>
              <DialogTitle>{t('delete.title', { name: confirm.title })}</DialogTitle>
              <DialogDescription>{t('delete.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setConfirm(null)}
              >
                {t('delete.cancel')}
              </Button>
              <Button
                variant="danger"
                className="min-h-11 md:min-h-9"
                data-task-delete-confirm=""
                onClick={() => {
                  const task = confirm;
                  setConfirm(null);
                  void runLifecycle(task, 'delete');
                }}
              >
                {t('delete.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

function FilterBar({
  filters,
  search,
  onSearch,
  onChange,
  categories,
  tags,
  goals,
}: {
  filters: TaskFilters;
  search: string;
  onSearch: (value: string) => void;
  onChange: (next: TaskFilters) => void;
  categories: readonly { id: string; name: string }[];
  tags: readonly { id: string; name: string }[];
  goals: readonly { id: string; title: string }[];
}) {
  const t = useTranslations('tasks');
  const id = useId();
  const [open, setOpen] = useState(false);
  const active = [
    filters.status,
    filters.priority,
    filters.categoryId,
    filters.tagId,
    filters.goalId,
    filters.dueFrom || null,
    filters.dueTo || null,
  ].filter((v) => v !== null).length;
  const select = (
    key: string,
    label: string,
    value: string,
    options: { value: string; label: string }[],
    apply: (value: string) => TaskFilters,
  ) => (
    <div className="flex min-w-36 flex-col gap-1.5 max-sm:flex-1">
      <Label htmlFor={`${id}-${key}`} className="text-xs text-text-secondary">
        {label}
      </Label>
      <NativeSelect
        id={`${id}-${key}`}
        value={value}
        className="min-h-11 md:min-h-9"
        data-task-filter={key}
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
  const date = (key: 'dueFrom' | 'dueTo') => (
    <div className="flex min-w-36 flex-col gap-1.5 max-sm:flex-1">
      <Label htmlFor={`${id}-${key}`} className="text-xs text-text-secondary">
        {t(`filter.${key}`)}
      </Label>
      <Input
        id={`${id}-${key}`}
        type="date"
        dir="ltr"
        className="min-h-11 text-start md:min-h-9"
        value={filters[key]}
        data-task-filter={key}
        onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
      />
    </div>
  );
  const all = { value: '', label: t('filter.all') };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-48 flex-1 flex-col gap-1.5">
          <Label htmlFor={`${id}-q`} className="text-xs text-text-secondary">
            {t('filter.search')}
          </Label>
          <div className="relative">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-text-secondary"
            />
            <Input
              id={`${id}-q`}
              type="search"
              dir="auto"
              className="min-h-11 ps-9 md:min-h-9"
              placeholder={t('filter.searchPlaceholder')}
              value={search}
              maxLength={100}
              onChange={(event) => onSearch(event.target.value)}
              data-task-search=""
            />
          </div>
        </div>
        {select(
          'state',
          t('filter.state'),
          filters.state,
          TASK_LIST_STATES.map((s) => ({ value: s, label: t(`states.${s}`) })),
          (v) => ({ ...filters, state: v as TaskListState }),
        )}
        {select(
          'sort',
          t('filter.sort'),
          filters.sort,
          TASK_SORTS.map((s) => ({ value: s, label: t(`sorts.${s}`) })),
          (v) => ({ ...filters, sort: v as TaskSort }),
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-11 md:min-h-9"
          aria-expanded={open}
          aria-controls={`${id}-more`}
          onClick={() => setOpen(!open)}
          data-filter-toggle=""
        >
          <SlidersHorizontalIcon aria-hidden="true" />
          {t('filter.toggle')}
          {active > 0 ? (
            <span className="rounded-full bg-accent/15 px-1.5 text-xs" aria-hidden="true">
              {active.toLocaleString()}
            </span>
          ) : null}
        </Button>
      </div>
      <div
        id={`${id}-more`}
        role="group"
        aria-label={t('filter.label')}
        hidden={!open}
        className="flex flex-wrap items-end gap-3"
      >
        {select(
          'status',
          t('filter.status'),
          filters.status ?? '',
          [all, ...TASK_STATUSES.map((s) => ({ value: s, label: t(`statuses.${s}`) }))],
          (v) => ({ ...filters, status: (v || null) as TaskStatus | null }),
        )}
        {select(
          'priority',
          t('filter.priority'),
          filters.priority ?? '',
          [all, ...TASK_PRIORITIES.map((s) => ({ value: s, label: t(`priorities.${s}`) }))],
          (v) => ({ ...filters, priority: (v || null) as TaskPriority | null }),
        )}
        {select(
          'category',
          t('filter.category'),
          filters.categoryId ?? '',
          [
            all,
            { value: 'none', label: t('filter.noCategory') },
            ...categories.map((c) => ({ value: c.id, label: c.name })),
          ],
          (v) => ({ ...filters, categoryId: v || null }),
        )}
        {select(
          'tag',
          t('filter.tag'),
          filters.tagId ?? '',
          [all, ...tags.map((tag) => ({ value: tag.id, label: tag.name }))],
          (v) => ({ ...filters, tagId: v || null }),
        )}
        {select(
          'goal',
          t('filter.goal'),
          filters.goalId ?? '',
          [
            all,
            { value: 'none', label: t('filter.noGoal') },
            ...goals.map((g) => ({ value: g.id, label: g.title })),
          ],
          (v) => ({ ...filters, goalId: v || null }),
        )}
        {date('dueFrom')}
        {date('dueTo')}
      </div>
    </div>
  );
}

function Empty({
  state,
  filtered,
  onCreate,
  onClear,
}: {
  state: TaskListState;
  filtered: boolean;
  onCreate: () => void;
  onClear: () => void;
}) {
  const t = useTranslations('tasks');
  if (filtered) {
    return (
      <EmptyState
        icon={<ListChecksIcon aria-hidden="true" />}
        title={t('empty.filteredTitle')}
        description={t('empty.filteredDescription')}
        data-tasks-empty="filtered"
        action={
          <Button variant="outline" className="min-h-11" onClick={onClear} data-filter-clear="">
            {t('filter.clear')}
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={<ListChecksIcon aria-hidden="true" />}
      title={t(`empty.${state}Title`)}
      description={t(`empty.${state}Description`)}
      data-tasks-empty={state}
      action={
        state === 'active' ? (
          <Button className="min-h-11" onClick={onCreate}>
            <PlusIcon aria-hidden="true" />
            {t('newTask')}
          </Button>
        ) : undefined
      }
    />
  );
}
