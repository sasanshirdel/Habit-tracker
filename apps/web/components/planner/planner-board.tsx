'use client';

import { addDays, firstFreeStart, shiftWithinDay, snapMinutes } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import type {
  PlannerBlock,
  PlannerConflictType,
  PlannerDay,
  PlannerView,
  Task,
} from '@habit/shared-types';
import { Button, cn } from '@habit/ui';
import { AlertTriangleIcon, GripVerticalIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { getDirection, type Locale } from '@/lib/i18n/config';
import {
  blockLengthFor,
  conflictsByBlock,
  DRAG_THRESHOLD,
  formatMinute,
  gridRange,
  keyboardStep,
  laneOf,
  MIN_BLOCK_PX,
  PX_PER_MINUTE,
  SNAP_MINUTES,
  unscheduledTasks,
  type PlannerViewMode,
} from '@/lib/planner/grid';
import { shortDate } from '@/lib/tasks/format';

/** Where a carried block (or a task being scheduled) would land. */
export type Carry = {
  source: 'block' | 'task';
  id: string;
  title: string;
  mode: 'keyboard' | 'pointer';
  /** `move` keeps the length; `resize` changes the end (pointer only). */
  action: 'move' | 'resize';
  date: string | null;
  startMinute: number;
  endMinute: number;
};

export interface PlannerBoardProps {
  view: PlannerViewMode;
  dates: readonly string[];
  plan: PlannerView;
  tasks: readonly Task[];
  calendar: CalendarSystem;
  onMove: (
    block: PlannerBlock,
    to: { date: string; startMinute: number; endMinute: number },
  ) => void;
  onCreate: (
    task: Task,
    at: { date: string; startMinute: number; endMinute: number },
  ) => Promise<PlannerBlock | null>;
  onEdit: (block: PlannerBlock) => void;
  onSchedule: (task: Task) => void;
}

type PointerStart = {
  x: number;
  y: number;
  source: 'block' | 'task';
  action: 'move' | 'resize';
  block: PlannerBlock | null;
  task: Task | null;
};

const dayAt = (x: number, y: number): { date: string; top: number } | null => {
  for (const el of document.elementsFromPoint(x, y)) {
    const date = (el as HTMLElement).dataset?.plannerDay;
    if (date) return { date, top: el.getBoundingClientRect().top };
  }
  return null;
};

/**
 * The planner's time grid and its unscheduled-task tray (backlog P4-07, ADR-0045): one column
 * per day (a CSS grid, so in fa the days flow right to left), quarter-hour snaps, available
 * hours shaded, blocks drawn by their times with conflict badges in words. Scheduling:
 *
 * - **Pointer**: drag a block's grip to move it (another day in the week view), its lower edge
 *   to resize it, or a tray task's grip onto a day (native pointer events, no library).
 * - **Keyboard**: a grip picks the block (or task) up with Space/Enter; Up/Down move it by 15
 *   minutes, Left/Right by a day in the week view (mirrored in RTL); Space/Enter drops, Escape
 *   or leaving cancels. Every step is announced; focus returns to the block after a drop.
 * - **Touch / everyone**: "Schedule…" on a task and the block's edit dialog ("Move to…").
 */
export function PlannerBoard({
  view,
  dates,
  plan,
  tasks,
  calendar,
  onMove,
  onCreate,
  onEdit,
  onSchedule,
}: PlannerBoardProps) {
  const t = useTranslations('planner');
  const locale = useLocale() as Locale;
  const dir = getDirection(locale);
  const hintId = useId();
  const [carry, setCarry] = useState<Carry | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const start = useRef<PointerStart | null>(null);
  const refocus = useRef<{ id: string; date: string } | null>(null);
  // Bumped when a created block is known, so the focus effect below runs once more.
  const [, setFocusTick] = useState(0);

  const days = plan.days.filter((d) => dates.includes(d.date));
  const blocks = plan.blocks.filter((b) => dates.includes(b.date));
  const range = gridRange(days, blocks);
  const height = (range.endMinute - range.startMinute) * PX_PER_MINUTE;
  const conflicts = conflictsByBlock(plan.conflicts);
  const tray = unscheduledTasks(tasks, plan.blocks);
  const time = (m: number) => formatMinute(m, locale);
  const dayLabel = (date: string) => shortDate(date, locale, calendar);
  const where = (c: { date: string | null; startMinute: number; endMinute: number }) => ({
    day: c.date ? dayLabel(c.date) : '',
    start: time(c.startMinute),
    end: time(c.endMinute),
  });

  // After a drop the block re-renders (optimistically) at its new place: give its grip focus.
  useEffect(() => {
    // Look in the target day's column: right after the drop the block still renders at its old
    // place until the optimistic update lands, and focusing that soon-removed copy would be lost.
    const target = refocus.current;
    if (target === null) return;
    const handle = document.querySelector<HTMLElement>(
      `[data-planner-day="${target.date}"] [data-planner-handle="${CSS.escape(target.id)}"]`,
    );
    if (handle) {
      handle.focus();
      refocus.current = null;
    }
  });

  const pickUpBlock = (
    block: PlannerBlock,
    mode: Carry['mode'],
    action: Carry['action'] = 'move',
  ) => {
    const next: Carry = {
      source: 'block',
      id: block.id,
      title: block.title,
      mode,
      action,
      date: block.date,
      startMinute: block.startMinute,
      endMinute: block.endMinute,
    };
    setCarry(next);
    setAnnouncement(t('keyboard.pickedUp', { title: block.title, ...where(next) }));
    return next;
  };

  const pickUpTask = (task: Task, mode: Carry['mode']) => {
    const length = blockLengthFor(task);
    const date = dates.includes(plan.today) ? plan.today : (dates[0] ?? plan.today);
    const day = days.find((d) => d.date === date);
    const window =
      day && day.startMinute !== null && day.endMinute !== null
        ? { startMinute: day.startMinute, endMinute: day.endMinute }
        : null;
    const startMinute =
      firstFreeStart(
        blocks.filter((b) => b.date === date),
        length,
        window,
        SNAP_MINUTES,
      ) ??
      window?.startMinute ??
      9 * 60;
    const next: Carry = {
      source: 'task',
      id: task.id,
      title: task.title,
      mode,
      action: 'move',
      date: mode === 'keyboard' ? date : null,
      startMinute,
      endMinute: Math.min(1440, startMinute + length),
    };
    setCarry(next);
    setAnnouncement(t('keyboard.pickedUp', { title: task.title, ...where(next) }));
  };

  const cancel = (title: string) => {
    setCarry(null);
    setAnnouncement(t('keyboard.cancelled', { title }));
  };

  const drop = (current: Carry, block: PlannerBlock | null, task: Task | null) => {
    setCarry(null);
    if (current.date === null) {
      cancel(current.title);
      return;
    }
    const target = {
      date: current.date,
      startMinute: current.startMinute,
      endMinute: current.endMinute,
    };
    if (block) {
      if (
        target.date === block.date &&
        target.startMinute === block.startMinute &&
        target.endMinute === block.endMinute
      ) {
        cancel(current.title);
        return;
      }
      refocus.current = { id: block.id, date: target.date };
      setAnnouncement(t('keyboard.dropped', { title: current.title, ...where(target) }));
      onMove(block, target);
    } else if (task) {
      setAnnouncement(t('keyboard.dropped', { title: current.title, ...where(target) }));
      void onCreate(task, target).then((created) => {
        if (created) {
          refocus.current = { id: created.id, date: created.date };
          setFocusTick((n) => n + 1);
        }
      });
    }
  };

  const onKey = (
    event: KeyboardEvent<HTMLButtonElement>,
    item: { block: PlannerBlock | null; task: Task | null; title: string },
  ) => {
    const id = item.block?.id ?? item.task?.id;
    const held = carry && carry.id === id && carry.mode === 'keyboard' ? carry : null;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (held) drop(held, item.block, item.task);
      else if (item.block) pickUpBlock(item.block, 'keyboard');
      else if (item.task) pickUpTask(item.task, 'keyboard');
      return;
    }
    if (!held) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel(held.title);
      return;
    }
    const step = keyboardStep(event.key, dir);
    if (!step) return;
    event.preventDefault();
    let date = held.date ?? dates[0]!;
    if (step.days !== 0) {
      const nextDate = addDays(date, step.days);
      if (view === 'day' || !dates.includes(nextDate)) {
        setAnnouncement(
          view === 'day' ? t('keyboard.dayOnlyInWeek') : t('keyboard.moved', where(held)),
        );
        return;
      }
      date = nextDate;
    }
    const moved = shiftWithinDay(held, step.minutes);
    const next = { ...held, date, ...moved };
    setCarry(next);
    setAnnouncement(t('keyboard.moved', where(next)));
  };

  const onPointerDown = (
    event: PointerEvent<HTMLElement>,
    item: { block: PlannerBlock | null; task: Task | null; action: Carry['action'] },
  ) => {
    if (event.button !== 0) return;
    start.current = {
      x: event.clientX,
      y: event.clientY,
      source: item.block ? 'block' : 'task',
      action: item.action,
      block: item.block,
      task: item.task,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const from = start.current;
    if (!from) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    const dragging = carry?.mode === 'pointer';
    if (!dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    const base =
      dragging && carry
        ? carry
        : from.block
          ? pickUpBlock(from.block, 'pointer', from.action)
          : null;
    if (!dragging && from.task) pickUpTask(from.task, 'pointer');
    const hit = dayAt(event.clientX, event.clientY);
    if (from.block) {
      const block = from.block;
      const delta = snapMinutes(dy / PX_PER_MINUTE, SNAP_MINUTES);
      if (from.action === 'resize') {
        const end = Math.min(
          1440,
          Math.max(block.startMinute + SNAP_MINUTES, block.endMinute + delta),
        );
        setCarry({
          ...(base as Carry),
          date: block.date,
          startMinute: block.startMinute,
          endMinute: end,
        });
        return;
      }
      const moved = shiftWithinDay(block, delta);
      const date = view === 'week' && hit ? hit.date : block.date;
      setCarry({ ...(base as Carry), date, ...moved });
      return;
    }
    if (from.task) {
      const length = blockLengthFor(from.task);
      if (!hit) {
        setCarry((c) => (c ? { ...c, date: null } : c));
        return;
      }
      const at = snapMinutes(
        range.startMinute + (event.clientY - hit.top) / PX_PER_MINUTE,
        SNAP_MINUTES,
      );
      const s = Math.min(1440 - length, Math.max(0, at));
      setCarry({
        source: 'task',
        id: from.task.id,
        title: from.task.title,
        mode: 'pointer',
        action: 'move',
        date: hit.date,
        startMinute: s,
        endMinute: s + length,
      });
    }
  };

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const from = start.current;
    start.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!from || carry?.mode !== 'pointer') return;
    drop(carry, from.block, from.task);
  };

  const onPointerCancel = () => {
    const from = start.current;
    start.current = null;
    if (from && carry?.mode === 'pointer') cancel(carry.title);
  };

  const pointerHandlers = {
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };

  return (
    <div className="flex flex-col gap-4 lg:flex-row-reverse lg:items-start" data-planner-board="">
      <p id={hintId} className="sr-only">
        {t('keyboard.hint')}
      </p>
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-planner-live="">
        {announcement}
      </div>

      <section
        aria-labelledby={`${hintId}-tray`}
        className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3 lg:w-64 lg:shrink-0"
        data-planner-tray=""
      >
        <h2 id={`${hintId}-tray`} className="text-sm font-semibold text-text-primary">
          {t('tray.title')}
        </h2>
        <p className="text-xs text-text-secondary">{t('tray.description')}</p>
        {tray.length === 0 ? (
          <p className="text-sm text-text-secondary" data-planner-tray-empty="">
            {t('tray.empty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {tray.map((task) => {
              const held = carry?.id === task.id;
              return (
                <li
                  key={task.id}
                  className={cn(
                    'flex items-center gap-1 rounded-md border border-border bg-surface-secondary p-1',
                    held && 'ring-2 ring-accent',
                  )}
                  data-planner-task={task.id}
                >
                  <button
                    type="button"
                    className="hidden size-11 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-text-secondary outline-none hover:bg-surface focus-visible:ring-[3px] focus-visible:ring-accent/50 md:flex"
                    aria-label={t('tray.handle', { title: task.title })}
                    aria-describedby={hintId}
                    aria-pressed={held}
                    data-planner-task-handle={task.id}
                    onKeyDown={(e) => onKey(e, { block: null, task, title: task.title })}
                    onBlur={() => {
                      if (carry?.id === task.id && carry.mode === 'keyboard') cancel(task.title);
                    }}
                    onPointerDown={(e) => onPointerDown(e, { block: null, task, action: 'move' })}
                    {...pointerHandlers}
                  >
                    <GripVerticalIcon aria-hidden="true" className="size-4" />
                  </button>
                  <div className="flex min-w-0 flex-1 flex-col ps-1">
                    <span className="truncate text-sm text-text-primary">{task.title}</span>
                    {task.estimatedMinutes !== null && (
                      <span className="text-xs text-text-secondary">
                        {t('tray.estimate', { minutes: task.estimatedMinutes })}
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 shrink-0"
                    aria-label={t('tray.scheduleLabel', { title: task.title })}
                    onClick={() => onSchedule(task)}
                  >
                    {t('tray.schedule')}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="min-w-0 flex-1 overflow-x-auto" data-planner-grid="">
        <div
          className="grid min-w-0 gap-px"
          style={{ gridTemplateColumns: `3.25rem repeat(${days.length}, minmax(0, 1fr))` }}
        >
          <div />
          {days.map((day) => (
            <DayHeader key={day.date} day={day} today={plan.today} label={dayLabel(day.date)} />
          ))}
          <div className="relative" style={{ blockSize: height }} aria-hidden="true">
            {hours(range).map((m) => (
              <span
                key={m}
                className="absolute end-1 -translate-y-1/2 text-xs text-text-secondary"
                style={{ insetBlockStart: (m - range.startMinute) * PX_PER_MINUTE }}
              >
                {m === range.startMinute ? '' : time(m)}
              </span>
            ))}
          </div>
          {days.map((day) => (
            <DayColumn
              key={day.date}
              day={day}
              range={range}
              height={height}
              blocks={blocks.filter((b) => b.date === day.date)}
              carry={carry && carry.date === day.date ? carry : null}
              heldId={carry?.id ?? null}
              conflicts={conflicts}
              hintId={hintId}
              time={time}
              onEdit={onEdit}
              onKey={onKey}
              onPointerDown={onPointerDown}
              onBlur={(block) => {
                if (carry?.id === block.id && carry.mode === 'keyboard') cancel(block.title);
              }}
              pointerHandlers={pointerHandlers}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function hours(range: { startMinute: number; endMinute: number }): number[] {
  const out: number[] = [];
  for (let m = range.startMinute; m <= range.endMinute; m += 60) out.push(m);
  return out;
}

function DayHeader({ day, today, label }: { day: PlannerDay; today: string; label: string }) {
  const t = useTranslations('planner');
  const duration = useDuration();
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-0.5 rounded-md border border-border bg-surface p-2 text-xs',
        day.date === today && 'border-accent',
      )}
      data-planner-day-header={day.date}
    >
      <span className="text-sm font-semibold break-words text-text-primary">
        {label}
        {day.date === today && <span className="sr-only"> ({t('summary.today')})</span>}
      </span>
      {day.startMinute === null ? (
        <span className="text-text-secondary">{t('summary.off')}</span>
      ) : (
        <span className="text-text-secondary">
          {t('summary.free', { free: duration(day.freeMinutes) })}
        </span>
      )}
      <span className="text-text-secondary">
        {t('summary.planned', { planned: duration(day.plannedMinutes) })}
      </span>
      {day.overCapacity && (
        <span
          className="inline-flex items-center gap-1 font-medium text-danger"
          data-planner-over-capacity={day.date}
        >
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {t('conflicts.over_capacity')}
        </span>
      )}
    </div>
  );
}

/** Formats minutes as "2 h 30 min" (Persian digits in fa). */
export function useDuration(): (minutes: number) => string {
  const t = useTranslations('planner.duration');
  return (total) => {
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    if (hours > 0 && minutes > 0) return t('hm', { hours, minutes });
    if (hours > 0) return t('h', { hours });
    return t('m', { minutes });
  };
}

interface DayColumnProps {
  day: PlannerDay;
  range: { startMinute: number; endMinute: number };
  height: number;
  blocks: PlannerBlock[];
  carry: Carry | null;
  heldId: string | null;
  conflicts: Map<string, PlannerConflictType[]>;
  hintId: string;
  time: (m: number) => string;
  onEdit: (block: PlannerBlock) => void;
  onKey: (
    event: KeyboardEvent<HTMLButtonElement>,
    item: { block: PlannerBlock | null; task: Task | null; title: string },
  ) => void;
  onPointerDown: (
    event: PointerEvent<HTMLElement>,
    item: { block: PlannerBlock | null; task: Task | null; action: Carry['action'] },
  ) => void;
  onBlur: (block: PlannerBlock) => void;
  pointerHandlers: {
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: () => void;
  };
}

function DayColumn({
  day,
  range,
  height,
  blocks,
  carry,
  heldId,
  conflicts,
  hintId,
  time,
  onEdit,
  onKey,
  onPointerDown,
  onBlur,
  pointerHandlers,
}: DayColumnProps) {
  const t = useTranslations('planner');
  const y = (m: number) =>
    (Math.min(Math.max(m, range.startMinute), range.endMinute) - range.startMinute) * PX_PER_MINUTE;
  const lanes = laneOf(blocks);
  return (
    <div
      className="relative min-w-0 overflow-hidden rounded-md border border-border bg-background"
      style={{ blockSize: height }}
      data-planner-day={day.date}
    >
      {/* Unavailable hours are shaded (the text summary says the same in the header). */}
      {day.startMinute === null || day.endMinute === null ? (
        <div className="absolute inset-0 bg-surface-secondary" aria-hidden="true" />
      ) : (
        <>
          <div
            className="absolute inset-x-0 bg-surface-secondary"
            style={{ insetBlockStart: 0, blockSize: y(day.startMinute) }}
            aria-hidden="true"
          />
          <div
            className="absolute inset-x-0 bg-surface-secondary"
            style={{ insetBlockStart: y(day.endMinute), blockSize: height - y(day.endMinute) }}
            aria-hidden="true"
          />
        </>
      )}
      {hours(range).map((m) => (
        <div
          key={m}
          className="absolute inset-x-0 border-t border-border"
          style={{ insetBlockStart: y(m) }}
          aria-hidden="true"
        />
      ))}
      <ul className="contents">
        {blocks.map((block) => (
          <BlockCard
            key={block.id}
            block={block}
            top={y(block.startMinute)}
            size={Math.max(MIN_BLOCK_PX, y(block.endMinute) - y(block.startMinute))}
            lane={lanes.get(block.id) ?? 0}
            held={heldId === block.id}
            types={conflicts.get(block.id) ?? []}
            hintId={hintId}
            time={time}
            onEdit={onEdit}
            onKey={onKey}
            onPointerDown={onPointerDown}
            onBlur={onBlur}
            pointerHandlers={pointerHandlers}
          />
        ))}
      </ul>
      {carry && (
        <div
          className="pointer-events-none absolute inset-x-1 z-20 rounded-md border-2 border-dashed border-accent bg-accent/10 p-1 text-xs font-medium text-text-primary"
          style={{
            insetBlockStart: y(carry.startMinute),
            blockSize: Math.max(24, y(carry.endMinute) - y(carry.startMinute)),
          }}
          data-planner-ghost=""
        >
          {t('block.time', { start: time(carry.startMinute), end: time(carry.endMinute) })}
        </div>
      )}
    </div>
  );
}

interface BlockCardProps {
  block: PlannerBlock;
  top: number;
  size: number;
  lane: number;
  held: boolean;
  types: PlannerConflictType[];
  hintId: string;
  time: (m: number) => string;
  onEdit: DayColumnProps['onEdit'];
  onKey: DayColumnProps['onKey'];
  onPointerDown: DayColumnProps['onPointerDown'];
  onBlur: DayColumnProps['onBlur'];
  pointerHandlers: DayColumnProps['pointerHandlers'];
}

const KIND_STYLES: Record<PlannerBlock['kind'], string> = {
  task: 'border-accent bg-surface-elevated',
  focus: 'border-accent bg-surface',
  break: 'border-border-strong bg-surface-secondary',
  event: 'border-border-strong bg-surface-elevated',
};

function BlockCard({
  block,
  top,
  size,
  lane,
  held,
  types,
  hintId,
  time,
  onEdit,
  onKey,
  onPointerDown,
  onBlur,
  pointerHandlers,
}: BlockCardProps) {
  const t = useTranslations('planner');
  const title = block.task?.title ?? block.title;
  const range = t('block.time', { start: time(block.startMinute), end: time(block.endMinute) });
  const state =
    block.kind === 'task' && block.task === null
      ? t('taskState.unlinked')
      : block.task && block.task.state !== 'active'
        ? t(`taskState.${block.task.state}`)
        : null;
  return (
    <li
      className={cn(
        'absolute z-10 flex overflow-hidden rounded-md border-s-4 border shadow-sm',
        KIND_STYLES[block.kind],
        types.length > 0 && 'border-danger',
        held && 'opacity-60 ring-2 ring-accent',
      )}
      style={{
        insetBlockStart: top,
        blockSize: size,
        insetInlineStart: `calc(0.125rem + ${lane * 0.75}rem)`,
        insetInlineEnd: '0.125rem',
      }}
      data-planner-block={block.id}
      data-planner-kind={block.kind}
    >
      <button
        type="button"
        className="relative z-10 hidden w-5 shrink-0 cursor-grab touch-none items-start justify-center pt-1.5 text-text-secondary outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 md:flex"
        aria-label={t('block.handle', { title })}
        aria-describedby={hintId}
        aria-pressed={held}
        data-planner-handle={block.id}
        onKeyDown={(e) => onKey(e, { block, task: null, title })}
        onBlur={() => onBlur(block)}
        onPointerDown={(e) => onPointerDown(e, { block, task: null, action: 'move' })}
        {...pointerHandlers}
      >
        <GripVerticalIcon aria-hidden="true" className="size-4" />
      </button>
      {/* The text sits outside the button: a button centres overflowing content vertically, which
          would clip the title of a short block. The button covers the whole card instead. */}
      <div className="pointer-events-none flex min-w-0 flex-1 flex-col items-start gap-0.5 p-1">
        <span className="w-full truncate text-xs font-semibold text-text-primary">{title}</span>
        <span className="text-xs text-text-secondary">
          {t(`kinds.${block.kind}`)} · {range}
        </span>
        {state && <span className="text-xs text-text-secondary">{state}</span>}
        {types.map((type) => (
          <span
            key={type}
            className="inline-flex max-w-full items-center gap-1 rounded-sm bg-danger px-1 text-xs font-medium text-danger-foreground"
            data-planner-conflict={type}
          >
            <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">{t(`conflicts.${type}`)}</span>
          </span>
        ))}
      </div>
      <button
        type="button"
        className="absolute inset-0 min-h-11 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50"
        aria-label={[
          t('block.edit', { title, start: time(block.startMinute), end: time(block.endMinute) }),
          ...types.map((type) => t(`conflicts.${type}`)),
          ...(state ? [state] : []),
        ].join('. ')}
        onClick={() => onEdit(block)}
        data-planner-edit={block.id}
      />
      <span
        className="absolute inset-x-0 bottom-0 z-10 hidden h-2 cursor-ns-resize touch-none md:block"
        aria-hidden="true"
        title={t('block.resize', { title })}
        data-planner-resize={block.id}
        onPointerDown={(e) => onPointerDown(e, { block, task: null, action: 'resize' })}
        {...pointerHandlers}
      />
    </li>
  );
}
