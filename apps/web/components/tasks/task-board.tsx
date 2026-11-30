'use client';

import type { Task, TaskStatus } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { cn } from '@habit/ui';
import { GripVerticalIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { getDirection, type Locale } from '@/lib/i18n/config';
import { BOARD_COLUMNS, boardStep, groupByStatus } from '@/lib/tasks/views';
import type { TaskHandlers } from './task-list';
import { TaskFacts, TaskMenu, TaskPriorityBadge } from './task-parts';
import { useCardMove } from './use-card-move';

/**
 * The kanban board (backlog P4-06, ADR-0043): one column per status in reading order (a CSS grid,
 * so in fa the columns flow right to left). Within a column, cards keep the list's sort — there is
 * no manual ordering. Moving a card changes its status:
 *
 * - **Pointer** and **keyboard** via `useCardMove` (shared with the Eisenhower matrix): drag the
 *   card's handle, or Space/Enter to pick it up, the arrow keys to choose a column (mirrored in
 *   RTL — `boardStep`), Space/Enter to drop, Escape to cancel; announced in a live region.
 * - **Touch**: the card's actions menu ("Move to…").
 *
 * Below `md` the board shows one column at a time behind tabs (ADR-0043); drag is desktop-only.
 * Archived and deleted lists are read-only (no handles).
 */
export function TaskBoard({
  tasks,
  today,
  calendar,
  readOnly,
  onEdit,
  onMove,
  onAction,
}: TaskHandlers & {
  tasks: readonly Task[];
  today: string;
  calendar: CalendarSystem;
  readOnly: boolean;
}) {
  const t = useTranslations('tasks');
  const locale = useLocale() as Locale;
  const dir = getDirection(locale);
  const id = useId();
  const groups = groupByStatus(tasks);
  const [tab, setTab] = useState<TaskStatus>('todo');
  const status = (s: TaskStatus) => t(`statuses.${s}`);
  const { carry, announcement, handleProps } = useCardMove<TaskStatus>({
    zones: BOARD_COLUMNS,
    zoneAttr: 'board-column',
    handleAttr: 'board-handle',
    zoneOf: (task) => task.status,
    step: (over, key) => boardStep(over, key, dir),
    announce: {
      pickedUp: (task, zone) => t('board.pickedUp', { title: task.title, status: status(zone) }),
      over: (zone) => t('board.over', { status: status(zone) }),
      dropped: (task, zone) => t('board.dropped', { title: task.title, status: status(zone) }),
      cancelled: (task, zone) => t('board.cancelled', { title: task.title, status: status(zone) }),
    },
    onDrop: (task, zone) => onMove(task, zone),
    onOver: setTab,
  });

  return (
    <div className="flex flex-col gap-3" data-task-board="">
      <p id={`${id}-hint`} className="sr-only">
        {readOnly ? t('board.readOnly') : t('board.hint')}
      </p>
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-board-live="">
        {announcement}
      </div>

      <div
        role="tablist"
        aria-label={t('board.columns')}
        className="grid grid-cols-4 gap-1 rounded-lg border border-border p-1 md:hidden"
      >
        {BOARD_COLUMNS.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            id={`${id}-tab-${s}`}
            aria-selected={tab === s}
            aria-controls={`${id}-col-${s}`}
            tabIndex={tab === s ? 0 : -1}
            className={cn(
              'flex min-h-11 flex-col items-center justify-center rounded-md px-1 text-xs leading-tight',
              tab === s ? 'bg-accent/15 font-semibold text-text-primary' : 'text-text-secondary',
              carry && carry.over === s && 'ring-2 ring-accent',
            )}
            onClick={() => setTab(s)}
            onKeyDown={(event) => {
              const next = boardStep(s, event.key, dir);
              if (!next) return;
              event.preventDefault();
              setTab(next);
              document.getElementById(`${id}-tab-${next}`)?.focus();
            }}
            data-board-tab={s}
          >
            <span>{status(s)}</span>
            <span aria-hidden="true">
              {groups[s].length.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US')}
            </span>
          </button>
        ))}
      </div>

      <div className="grid gap-3 md:grid-cols-4" aria-label={t('board.label')} role="group">
        {BOARD_COLUMNS.map((s) => (
          <section
            key={s}
            id={`${id}-col-${s}`}
            aria-labelledby={`${id}-head-${s}`}
            data-board-column={s}
            className={cn(
              'flex min-h-40 min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface-secondary/50 p-2 transition-colors',
              tab !== s && 'max-md:hidden',
              carry &&
                carry.over === s &&
                carry.over !== carry.from &&
                'border-accent bg-accent/10',
            )}
          >
            <h2
              id={`${id}-head-${s}`}
              className="px-1 py-1 text-sm font-semibold text-text-primary"
            >
              {t('board.column', { status: status(s), count: groups[s].length })}
            </h2>
            {groups[s].length === 0 ? (
              <p className="px-1 py-4 text-sm text-text-secondary">{t('board.empty')}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {groups[s].map((task) => {
                  const moving = carry?.taskId === task.id ? carry : null;
                  return (
                    <li
                      key={task.id}
                      data-board-card={task.id}
                      className={cn(
                        'flex items-start gap-1 rounded-md border border-border bg-surface p-2 shadow-xs',
                        moving && 'border-accent ring-2 ring-accent/50',
                        moving?.mode === 'pointer' &&
                          'pointer-events-none relative z-10 opacity-90 shadow-lg',
                      )}
                      style={
                        moving?.mode === 'pointer'
                          ? { transform: `translate(${moving.dx}px, ${moving.dy}px)` }
                          : undefined
                      }
                    >
                      {readOnly ? null : (
                        <button
                          type="button"
                          className="hidden size-9 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-text-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 active:cursor-grabbing md:inline-flex"
                          aria-label={t('board.handle', { title: task.title })}
                          aria-describedby={`${id}-hint`}
                          {...handleProps(task)}
                        >
                          <GripVerticalIcon aria-hidden="true" className="size-4" />
                        </button>
                      )}
                      <div className="flex min-w-0 flex-1 flex-col gap-2 py-1">
                        <h3
                          className="text-sm font-medium break-words text-text-primary"
                          dir="auto"
                        >
                          {task.archivedAt === null && task.deletedAt === null ? (
                            <button
                              type="button"
                              className="min-h-11 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 hover:underline md:min-h-6"
                              aria-label={t('card.open', { title: task.title })}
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
                          <TaskPriorityBadge priority={task.priority} />
                        </div>
                        <TaskFacts task={task} today={today} calendar={calendar} />
                      </div>
                      <TaskMenu
                        task={task}
                        onMove={(next) => onMove(task, next)}
                        onAction={(action) => onAction(task, action)}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
