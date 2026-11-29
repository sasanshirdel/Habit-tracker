'use client';

import type { Task, TaskStatus } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { cn } from '@habit/ui';
import { GripVerticalIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { getDirection, type Locale } from '@/lib/i18n/config';
import { BOARD_COLUMNS, boardStep, DRAG_THRESHOLD, groupByStatus } from '@/lib/tasks/views';
import type { TaskHandlers } from './task-list';
import { TaskFacts, TaskMenu, TaskPriorityBadge } from './task-parts';

/** A card being moved: by keyboard (`over` changes with the arrow keys) or by pointer. */
type Carry = {
  taskId: string;
  title: string;
  from: TaskStatus;
  over: TaskStatus;
  mode: 'keyboard' | 'pointer';
  /** Pointer offset from where the drag started (CSS px). */
  dx: number;
  dy: number;
};

/**
 * The kanban board (backlog P4-06, ADR-0043): one column per status in reading order (a CSS grid,
 * so in fa the columns flow right to left). Within a column, cards keep the list's sort — there is
 * no manual ordering. Moving a card changes its status:
 *
 * - **Pointer**: drag the card's handle (native pointer events with pointer capture, no library).
 * - **Keyboard**: focus the handle, Space/Enter picks the card up, the arrow keys choose a column
 *   (mirrored in RTL — `boardStep`), Space/Enter drops, Escape (or leaving the handle) cancels.
 *   Each step is announced in a polite live region.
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
  const [carry, setCarry] = useState<Carry | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [tab, setTab] = useState<TaskStatus>('todo');
  const start = useRef<{ x: number; y: number; task: Task } | null>(null);
  const refocus = useRef<{ taskId: string; status: TaskStatus } | null>(null);
  const status = (s: TaskStatus) => t(`statuses.${s}`);

  // After a drop the card re-renders in its new column (once the optimistic update lands): give
  // its handle focus back there.
  useEffect(() => {
    const target = refocus.current;
    if (target === null) return;
    const handle = document.querySelector<HTMLElement>(
      `[data-board-column="${target.status}"] [data-board-handle="${CSS.escape(target.taskId)}"]`,
    );
    if (handle) {
      handle.focus();
      refocus.current = null;
    }
  });

  const drop = (task: Task, target: TaskStatus) => {
    setCarry(null);
    if (target === task.status) {
      setAnnouncement(t('board.cancelled', { title: task.title, status: status(task.status) }));
      return;
    }
    refocus.current = { taskId: task.id, status: target };
    setAnnouncement(t('board.dropped', { title: task.title, status: status(target) }));
    onMove(task, target);
  };

  const cancel = (task: Task) => {
    setCarry(null);
    setAnnouncement(t('board.cancelled', { title: task.title, status: status(task.status) }));
  };

  const onKeyDown = (task: Task, event: KeyboardEvent<HTMLButtonElement>) => {
    const held = carry?.taskId === task.id && carry.mode === 'keyboard' ? carry : null;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (held) {
        drop(task, held.over);
      } else {
        setCarry({
          taskId: task.id,
          title: task.title,
          from: task.status,
          over: task.status,
          mode: 'keyboard',
          dx: 0,
          dy: 0,
        });
        setAnnouncement(t('board.pickedUp', { title: task.title, status: status(task.status) }));
      }
      return;
    }
    if (!held) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel(task);
      return;
    }
    const next = boardStep(held.over, event.key, dir);
    if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
    }
    if (next) {
      setCarry({ ...held, over: next });
      setTab(next);
      setAnnouncement(t('board.over', { status: status(next) }));
    }
  };

  const columnAt = (x: number, y: number): TaskStatus | null => {
    for (const el of document.elementsFromPoint(x, y)) {
      const value = (el as HTMLElement).dataset?.boardColumn;
      if (value && (BOARD_COLUMNS as readonly string[]).includes(value)) {
        return value as TaskStatus;
      }
    }
    return null;
  };

  const onPointerDown = (task: Task, event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    start.current = { x: event.clientX, y: event.clientY, task };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (task: Task, event: PointerEvent<HTMLButtonElement>) => {
    const from = start.current;
    if (!from || from.task.id !== task.id) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (carry?.mode !== 'pointer' && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    const over = columnAt(event.clientX, event.clientY) ?? carry?.over ?? task.status;
    if (carry?.mode !== 'pointer') {
      setAnnouncement(t('board.pickedUp', { title: task.title, status: status(task.status) }));
    }
    setCarry({
      taskId: task.id,
      title: task.title,
      from: task.status,
      over,
      mode: 'pointer',
      dx,
      dy,
    });
  };

  const onPointerUp = (task: Task, event: PointerEvent<HTMLButtonElement>) => {
    const from = start.current;
    start.current = null;
    if (!from || carry?.mode !== 'pointer') return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    drop(task, columnAt(event.clientX, event.clientY) ?? carry.over);
  };

  const onPointerCancel = (task: Task) => {
    start.current = null;
    if (carry?.mode === 'pointer') cancel(task);
  };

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
                          aria-pressed={moving?.mode === 'keyboard'}
                          data-board-handle={task.id}
                          onKeyDown={(event) => onKeyDown(task, event)}
                          onBlur={() => {
                            if (moving?.mode === 'keyboard') cancel(task);
                          }}
                          onPointerDown={(event) => onPointerDown(task, event)}
                          onPointerMove={(event) => onPointerMove(task, event)}
                          onPointerUp={(event) => onPointerUp(task, event)}
                          onPointerCancel={() => onPointerCancel(task)}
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
