'use client';

import type { Task } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { cn } from '@habit/ui';
import {
  CalendarClockIcon,
  ForwardIcon,
  GripVerticalIcon,
  InboxIcon,
  ArchiveXIcon,
  ZapIcon,
  type LucideIcon,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { createElement, useId, useState } from 'react';
import { getDirection, type Locale } from '@/lib/i18n/config';
import {
  closedCount,
  groupByZone,
  MATRIX_TRAY,
  MATRIX_ZONES,
  matrixStep,
  showsUrgencyHint,
  zoneOf,
  type MatrixZone,
} from '@/lib/tasks/matrix';
import type { TaskHandlers } from './task-list';
import { TaskFacts, TaskMenu, TaskPriorityBadge } from './task-parts';
import { useCardMove } from './use-card-move';

const ZONE_ICONS: Record<MatrixZone, LucideIcon> = {
  do_first: ZapIcon,
  schedule: CalendarClockIcon,
  delegate: ForwardIcon,
  eliminate: ArchiveXIcon,
  unclassified: InboxIcon,
};

/**
 * The Eisenhower matrix (backlog P4-08, ADR-0046): open top-level tasks in four quadrants — Do
 * first (urgent + important), Schedule (important), Delegate (urgent), Eliminate (neither) — and an
 * "Unclassified" tray for tasks not placed yet. The grid is a CSS grid in reading order, so in fa
 * the urgent column sits on the right. Every quadrant is named in words with its two axes (never
 * colour alone). Moving a card sets its flags (`onClassify`, optimistic with rollback):
 *
 * - **Pointer** and **keyboard** via `useCardMove` (shared with the kanban board): drag the
 *   handle, or Space/Enter to pick up, arrows between quadrants (mirrored in RTL; Down from the
 *   bottom row reaches the tray), Space/Enter to drop, Escape to cancel; a live region announces
 *   each step and focus returns to the card's handle in its new place.
 * - **Touch**: the card's actions menu "Move to" every other quadrant / the tray.
 *
 * Below `md` one quadrant (or the tray) shows at a time behind tabs; drag is desktop-only.
 * Archived and deleted lists are read-only. Completed and cancelled tasks are left out (counted).
 */
export function TaskMatrix({
  tasks,
  today,
  calendar,
  readOnly,
  onEdit,
  onMove,
  onAction,
  onClassify,
}: TaskHandlers & {
  tasks: readonly Task[];
  today: string;
  calendar: CalendarSystem;
  readOnly: boolean;
  onClassify: (task: Task, zone: MatrixZone) => void;
}) {
  const t = useTranslations('tasks');
  const locale = useLocale() as Locale;
  const dir = getDirection(locale);
  const id = useId();
  const groups = groupByZone(tasks);
  const hidden = closedCount(tasks);
  const [tab, setTab] = useState<MatrixZone>('do_first');
  const zoneName = (zone: MatrixZone) => t(`quadrants.${zone}`);
  const { carry, announcement, handleProps } = useCardMove<MatrixZone>({
    zones: MATRIX_ZONES,
    zoneAttr: 'matrix-zone',
    handleAttr: 'matrix-handle',
    zoneOf,
    step: (over, key) => matrixStep(over, key, dir),
    announce: {
      pickedUp: (task, zone) => t('matrix.pickedUp', { title: task.title, zone: zoneName(zone) }),
      over: (zone) => t('matrix.over', { zone: zoneName(zone) }),
      dropped: (task, zone) => t('matrix.dropped', { title: task.title, zone: zoneName(zone) }),
      cancelled: (task, zone) => t('matrix.cancelled', { title: task.title, zone: zoneName(zone) }),
    },
    onDrop: onClassify,
    onOver: setTab,
  });
  const count = (n: number) => n.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US');

  const zone = (z: MatrixZone) => {
    const list = groups[z];
    const tray = z === MATRIX_TRAY;
    return (
      <section
        key={z}
        id={`${id}-zone-${z}`}
        aria-labelledby={`${id}-head-${z}`}
        data-matrix-zone={z}
        className={cn(
          'flex min-h-40 min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface-secondary/50 p-2 transition-colors',
          z === 'do_first' && 'border-s-4 border-s-danger/70',
          z === 'schedule' && 'border-s-4 border-s-accent/70',
          tray && 'border-dashed md:min-h-28',
          tab !== z && 'max-md:hidden',
          carry && carry.over === z && carry.over !== carry.from && 'border-accent bg-accent/10',
        )}
      >
        <div className="flex items-start gap-2 px-1 py-1">
          {createElement(ZONE_ICONS[z], {
            'aria-hidden': true,
            className: 'mt-0.5 size-4 shrink-0 text-text-secondary',
          })}
          <div className="flex min-w-0 flex-col">
            <h2 id={`${id}-head-${z}`} className="text-sm font-semibold text-text-primary">
              {t('matrix.zone', { zone: zoneName(z), count: list.length })}
            </h2>
            <p className="text-xs text-text-secondary">{t(`quadrantHints.${z}`)}</p>
          </div>
        </div>
        {list.length === 0 ? (
          <p className="px-1 py-3 text-sm text-text-secondary">
            {tray ? t('matrix.trayEmpty') : t('matrix.empty')}
          </p>
        ) : (
          <ul
            className={cn('flex flex-col gap-2', tray && 'md:grid md:grid-cols-2 xl:grid-cols-3')}
          >
            {list.map((task) => {
              const moving = carry?.taskId === task.id ? carry : null;
              return (
                <li
                  key={task.id}
                  data-matrix-card={task.id}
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
                      aria-label={t('matrix.handle', { title: task.title })}
                      aria-describedby={`${id}-hint`}
                      {...handleProps(task)}
                    >
                      <GripVerticalIcon aria-hidden="true" className="size-4" />
                    </button>
                  )}
                  <div className="flex min-w-0 flex-1 flex-col gap-2 py-1">
                    <h3 className="text-sm font-medium break-words text-text-primary" dir="auto">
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
                    <div className="flex flex-wrap items-center gap-2">
                      <TaskPriorityBadge priority={task.priority} />
                      {showsUrgencyHint(task, today) ? (
                        <span
                          className="rounded-full border border-danger/50 px-2 py-0.5 text-xs text-danger"
                          data-urgency-hint=""
                        >
                          {t('matrix.dueSoon')}
                        </span>
                      ) : null}
                    </div>
                    <TaskFacts task={task} today={today} calendar={calendar} />
                  </div>
                  <TaskMenu
                    task={task}
                    onMove={(next) => onMove(task, next)}
                    onAction={(action) => onAction(task, action)}
                    moves={{
                      label: t('matrix.moveTo'),
                      items: MATRIX_ZONES.filter((other) => other !== zoneOf(task)).map(
                        (other) => ({
                          key: other,
                          label: zoneName(other),
                          icon: createElement(ZONE_ICONS[other], { 'aria-hidden': true }),
                          onSelect: () => onClassify(task, other),
                        }),
                      ),
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>
    );
  };

  return (
    <div className="flex flex-col gap-3" data-task-matrix="">
      <p id={`${id}-hint`} className="sr-only">
        {readOnly ? t('matrix.readOnly') : t('matrix.hint')}
      </p>
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-matrix-live="">
        {announcement}
      </div>
      {hidden > 0 ? (
        <p className="text-sm text-text-secondary" data-matrix-closed="">
          {t('matrix.closedHidden', { count: hidden })}
        </p>
      ) : null}

      <div
        role="tablist"
        aria-label={t('matrix.zones')}
        className="grid grid-cols-4 gap-1 rounded-lg border border-border p-1 md:hidden"
      >
        {MATRIX_ZONES.map((z) => (
          <button
            key={z}
            type="button"
            role="tab"
            id={`${id}-tab-${z}`}
            aria-selected={tab === z}
            aria-controls={`${id}-zone-${z}`}
            tabIndex={tab === z ? 0 : -1}
            className={cn(
              'flex min-h-11 min-w-0 flex-col items-center justify-center rounded-md px-0.5 py-1 text-center text-xs leading-tight break-words',
              // Four quadrant tabs share the row; the tray gets its own row so no name is clipped at 360 px.
              z === MATRIX_TRAY && 'col-span-4 flex-row gap-1.5',
              tab === z ? 'bg-accent/15 font-semibold text-text-primary' : 'text-text-secondary',
              carry && carry.over === z && 'ring-2 ring-accent',
            )}
            onClick={() => setTab(z)}
            onKeyDown={(event) => {
              const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
              const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
              const index = MATRIX_ZONES.indexOf(z);
              const delta = event.key === forward ? 1 : event.key === back ? -1 : 0;
              const next = MATRIX_ZONES[index + delta];
              if (delta === 0 || next === undefined) return;
              event.preventDefault();
              setTab(next);
              document.getElementById(`${id}-tab-${next}`)?.focus();
            }}
            data-matrix-tab={z}
          >
            <span>{zoneName(z)}</span>
            <span aria-hidden="true">{count(groups[z].length)}</span>
          </button>
        ))}
      </div>

      <div role="group" aria-label={t('matrix.label')} className="flex flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)]">
          <span aria-hidden="true" className="hidden md:block" />
          <p
            className="hidden text-center text-xs font-semibold tracking-wide text-text-secondary uppercase md:block"
            data-matrix-axis="urgent"
          >
            {t('matrix.urgent')}
          </p>
          <p
            className="hidden text-center text-xs font-semibold tracking-wide text-text-secondary uppercase md:block"
            data-matrix-axis="not-urgent"
          >
            {t('matrix.notUrgent')}
          </p>
          <p
            className="hidden max-w-24 self-center text-end text-xs font-semibold tracking-wide text-text-secondary uppercase md:block"
            data-matrix-axis="important"
          >
            {t('matrix.important')}
          </p>
          {zone('do_first')}
          {zone('schedule')}
          <p
            className="hidden max-w-24 self-center text-end text-xs font-semibold tracking-wide text-text-secondary uppercase md:block"
            data-matrix-axis="not-important"
          >
            {t('matrix.notImportant')}
          </p>
          {zone('delegate')}
          {zone('eliminate')}
        </div>
        {zone(MATRIX_TRAY)}
      </div>
    </div>
  );
}
