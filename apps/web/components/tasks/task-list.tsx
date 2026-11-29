'use client';

import type { Task, TaskStatus } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { cn } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useId } from 'react';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';
import { agendaGroups } from '@/lib/tasks/views';
import {
  TaskFacts,
  TaskMenu,
  TaskPriorityBadge,
  TaskStatusBadge,
  type TaskMenuAction,
} from './task-parts';

export interface TaskHandlers {
  onEdit: (task: Task) => void;
  onMove: (task: Task, status: TaskStatus) => void;
  onAction: (task: Task, action: TaskMenuAction) => void;
}

interface RowProps extends TaskHandlers {
  task: Task;
  today: string;
  calendar: CalendarSystem;
  showDue?: boolean;
}

/**
 * One task as a row: a checkbox that completes / reopens it (optimistic, like a kanban move), its
 * title (opens the edit dialog), status and priority, facts, and the actions menu. Archived and
 * deleted tasks are read-only: no checkbox, the title is plain text.
 */
export function TaskRow({ task, today, calendar, showDue, onEdit, onMove, onAction }: RowProps) {
  const t = useTranslations('tasks.card');
  const id = useId();
  const editable = task.archivedAt === null && task.deletedAt === null;
  const completed = task.status === 'completed';
  return (
    <article
      className="flex items-start gap-3 rounded-lg border border-border bg-surface p-3"
      data-task-row={task.id}
    >
      {editable ? (
        <label className="-m-1.5 inline-flex size-11 shrink-0 cursor-pointer items-center justify-center md:size-9">
          <input
            type="checkbox"
            className="size-5 accent-accent"
            checked={completed}
            aria-label={
              completed ? t('reopen', { title: task.title }) : t('complete', { title: task.title })
            }
            aria-describedby={`${id}-title`}
            onChange={() => onMove(task, completed ? 'todo' : 'completed')}
            data-task-complete=""
          />
        </label>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <h3
          id={`${id}-title`}
          className={cn(
            'text-base font-medium break-words text-text-primary',
            (completed || task.status === 'cancelled') && 'text-text-secondary line-through',
          )}
          dir="auto"
        >
          {editable ? (
            <button
              type="button"
              className="min-h-11 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 hover:underline md:min-h-6"
              aria-label={t('open', { title: task.title })}
              onClick={() => onEdit(task)}
              data-task-open=""
            >
              {task.title}
            </button>
          ) : (
            task.title
          )}
        </h3>
        <div className="flex flex-wrap gap-2">
          <TaskStatusBadge status={task.status} />
          <TaskPriorityBadge priority={task.priority} />
        </div>
        <TaskFacts task={task} today={today} calendar={calendar} showDue={showDue ?? true} />
      </div>
      <TaskMenu
        task={task}
        onMove={(status) => onMove(task, status)}
        onAction={(action) => onAction(task, action)}
      />
    </article>
  );
}

/** The list view: every task in the chosen order. */
export function TaskListView({
  tasks,
  today,
  calendar,
  ...handlers
}: TaskHandlers & { tasks: readonly Task[]; today: string; calendar: CalendarSystem }) {
  return (
    <ul className="flex flex-col gap-2" data-task-list="">
      {tasks.map((task) => (
        <li key={task.id}>
          <TaskRow task={task} today={today} calendar={calendar} {...handlers} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The calendar view (PRD §3.3 "Calendar"): an agenda of the tasks by due date — overdue first, then
 * one section per day in the user's calendar (Solar Hijri in fa), then tasks without a due date.
 * An agenda rather than a month grid: it reads the same at 360 px and to a screen reader, and the
 * due-range filter picks the period (ADR-0043). Time-blocking is the planner's job (P4-07).
 */
export function TaskCalendarView({
  tasks,
  today,
  calendar,
  ...handlers
}: TaskHandlers & { tasks: readonly Task[]; today: string; calendar: CalendarSystem }) {
  const t = useTranslations('tasks.calendar');
  const locale = useLocale() as Locale;
  const id = useId();
  return (
    <div
      className="flex flex-col gap-6"
      aria-label={t('label')}
      role="region"
      data-task-calendar=""
    >
      {agendaGroups(tasks, today).map((group, index) => {
        const key = group.kind === 'day' ? group.date : group.kind;
        const heading =
          group.kind === 'overdue'
            ? t('overdue')
            : group.kind === 'none'
              ? t('noDue')
              : longDate(group.date, locale, calendar);
        return (
          <section
            key={key}
            aria-labelledby={`${id}-${index}`}
            className="flex flex-col gap-2"
            data-agenda-group={key}
          >
            <h2
              id={`${id}-${index}`}
              className={cn(
                'flex items-center gap-2 text-sm font-semibold text-text-secondary',
                group.kind === 'overdue' && 'text-danger',
              )}
            >
              {heading}
              {group.kind === 'day' && group.date === today ? (
                <span className="rounded-full border border-accent/60 bg-accent/15 px-2 text-xs text-text-primary">
                  {t('today')}
                </span>
              ) : null}
            </h2>
            <ul className="flex flex-col gap-2">
              {group.tasks.map((task) => (
                <li key={task.id}>
                  <TaskRow
                    task={task}
                    today={today}
                    calendar={calendar}
                    showDue={group.kind === 'overdue'}
                    {...handlers}
                  />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
