'use client';

import type { Task, TaskPriority, TaskStatus } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@habit/ui';
import {
  CalendarIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  EllipsisVerticalIcon,
  FlagIcon,
  ListChecksIcon,
  ListTreeIcon,
  TagIcon,
  TargetIcon,
  type LucideIcon,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { RecurringBadge } from './task-repeat';
import { createElement, type ReactNode } from 'react';
import type { Locale } from '@/lib/i18n/config';
import { BOARD_COLUMNS, isOverdue } from '@/lib/tasks/views';
import { shortDate } from '@/lib/tasks/format';

/** Each status has its own icon, so it never relies on colour alone. */
const STATUS_ICONS: Record<TaskStatus, LucideIcon> = {
  todo: CircleDashedIcon,
  in_progress: CircleDotIcon,
  completed: CircleCheckIcon,
  cancelled: CircleXIcon,
};

const PILL =
  'inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap';

export function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const t = useTranslations('tasks.statuses');
  return (
    <span
      className={cn(
        PILL,
        status === 'completed'
          ? 'border-accent/60 bg-accent/15 text-text-primary'
          : status === 'cancelled'
            ? 'border-border text-text-secondary'
            : 'border-border-strong text-text-primary',
      )}
      data-task-status={status}
    >
      {createElement(STATUS_ICONS[status], { 'aria-hidden': true, className: 'size-3.5' })}
      {t(status)}
    </span>
  );
}

export function TaskPriorityBadge({ priority }: { priority: TaskPriority }) {
  const t = useTranslations('tasks');
  const strong = priority === 'high' || priority === 'critical';
  return (
    <span
      className={cn(
        PILL,
        strong ? 'border-accent/60 text-text-primary' : 'border-border text-text-secondary',
        priority === 'critical' && 'bg-accent/15',
      )}
      data-task-priority={priority}
    >
      <FlagIcon aria-hidden="true" className="size-3.5" />
      <span className="sr-only">
        {t('priorityLabel', { priority: t(`priorities.${priority}`) })}
      </span>
      <span aria-hidden="true">{t(`priorities.${priority}`)}</span>
    </span>
  );
}

/** Due date, counts of subtasks and checklist, tags and goal of a task (a line of small facts). */
export function TaskFacts({
  task,
  today,
  calendar,
  showDue = true,
}: {
  task: Task;
  today: string;
  calendar: CalendarSystem;
  showDue?: boolean;
}) {
  const t = useTranslations('tasks.card');
  const locale = useLocale() as Locale;
  const done = task.checklist.filter((item) => item.done).length;
  const overdue = isOverdue(task, today);
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
      {showDue && task.dueDate !== null ? (
        <li
          className={cn('inline-flex items-center gap-1', overdue && 'font-medium text-danger')}
          data-task-due={task.dueDate}
        >
          <CalendarIcon aria-hidden="true" className="size-3.5" />
          {t('due', { due: shortDate(task.dueDate, locale, calendar) })}
          {overdue ? ` · ${t('overdue')}` : null}
        </li>
      ) : null}
      {task.subtasks.total > 0 ? (
        <li className="inline-flex items-center gap-1">
          <ListTreeIcon aria-hidden="true" className="size-3.5 rtl:-scale-x-100" />
          {t('subtasks', task.subtasks)}
        </li>
      ) : null}
      {task.checklist.length > 0 ? (
        <li className="inline-flex items-center gap-1" data-task-checklist-count="">
          <ListChecksIcon aria-hidden="true" className="size-3.5 rtl:-scale-x-100" />
          {t('checklist', { completed: done, total: task.checklist.length })}
        </li>
      ) : null}
      {task.recurrence ? <RecurringBadge rule={task.recurrence.rule} calendar={calendar} /> : null}
      {task.goal ? (
        <li className="inline-flex min-w-0 items-center gap-1">
          <TargetIcon aria-hidden="true" className="size-3.5" />
          <span className="truncate" dir="auto">
            {t('goal', { goal: task.goal.title })}
          </span>
        </li>
      ) : null}
      {task.tags.map((tag) => (
        <li key={tag.id} className="inline-flex items-center gap-1" data-task-tag={tag.name}>
          <TagIcon aria-hidden="true" className="size-3.5" />
          <span dir="auto">{tag.name}</span>
        </li>
      ))}
    </ul>
  );
}

export type TaskMenuAction = 'edit' | 'archive' | 'restore' | 'delete' | 'undelete';

/**
 * A task's actions menu: "Move to…" each other status (the touch alternative to dragging), then
 * edit / archive / delete — or restore / undelete for archived and deleted tasks. Its trigger is a
 * 44 px target on phones.
 */
export function TaskMenu({
  task,
  onMove,
  onAction,
  moves,
}: {
  task: Task;
  onMove: (status: TaskStatus) => void;
  onAction: (action: TaskMenuAction) => void;
  /**
   * Replaces the "Move to…" status group (the Eisenhower matrix moves between quadrants, P4-08):
   * a heading and the other places the card can go.
   */
  moves?: {
    label: string;
    items: { key: string; label: string; icon?: ReactNode; onSelect: () => void }[];
  };
}) {
  const t = useTranslations('tasks');
  const deleted = task.deletedAt !== null;
  const archived = task.archivedAt !== null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0 md:size-9"
          aria-label={t('actions.menu', { title: task.title })}
          data-task-menu={task.id}
        >
          <EllipsisVerticalIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {!deleted && !archived ? (
          <>
            <DropdownMenuLabel>{moves ? moves.label : t('actions.moveTo')}</DropdownMenuLabel>
            <DropdownMenuGroup>
              {moves
                ? moves.items.map((item) => (
                    <DropdownMenuItem
                      key={item.key}
                      className="max-md:min-h-11"
                      data-move-to-zone={item.key}
                      onSelect={item.onSelect}
                    >
                      {item.icon}
                      {item.label}
                    </DropdownMenuItem>
                  ))
                : null}
              {moves
                ? null
                : BOARD_COLUMNS.filter((status) => status !== task.status).map((status) => (
                    <DropdownMenuItem
                      key={status}
                      className="max-md:min-h-11"
                      data-move-to={status}
                      onSelect={() => onMove(status)}
                    >
                      {createElement(STATUS_ICONS[status], { 'aria-hidden': true })}
                      {t(`statuses.${status}`)}
                    </DropdownMenuItem>
                  ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="max-md:min-h-11"
              data-task-action="edit"
              onSelect={() => onAction('edit')}
            >
              {t('actions.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="max-md:min-h-11"
              data-task-action="archive"
              onSelect={() => onAction('archive')}
            >
              {t('actions.archive')}
            </DropdownMenuItem>
          </>
        ) : null}
        {archived && !deleted ? (
          <DropdownMenuItem
            className="max-md:min-h-11"
            data-task-action="restore"
            onSelect={() => onAction('restore')}
          >
            {t('actions.restore')}
          </DropdownMenuItem>
        ) : null}
        {deleted ? (
          <DropdownMenuItem
            className="max-md:min-h-11"
            data-task-action="undelete"
            onSelect={() => onAction('undelete')}
          >
            {t('actions.undelete')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            className="text-danger max-md:min-h-11"
            data-task-action="delete"
            onSelect={() => onAction('delete')}
          >
            {t('actions.delete')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
