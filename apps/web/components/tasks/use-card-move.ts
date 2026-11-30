'use client';

import type { Task } from '@habit/shared-types';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { DRAG_THRESHOLD } from '@/lib/tasks/views';

/** A card being moved: by keyboard (`over` changes with the arrow keys) or by pointer. */
export type CardCarry<Z extends string> = {
  taskId: string;
  from: Z;
  over: Z;
  mode: 'keyboard' | 'pointer';
  /** Pointer offset from where the drag started (CSS px). */
  dx: number;
  dy: number;
};

export interface CardMoveOptions<Z extends string> {
  /** Every drop zone; each zone element carries `data-{zoneAttr}="<zone>"`. */
  zones: readonly Z[];
  /** The `data-*` attribute of zone elements, e.g. `board-column` → `data-board-column`. */
  zoneAttr: string;
  /** The `data-*` attribute of card handles (its value is the task id). */
  handleAttr: string;
  /** Where a task sits now. */
  zoneOf: (task: Task) => Z;
  /** The zone a key moves a held card to, or `null` (already mirrored for the direction). */
  step: (over: Z, key: string) => Z | null;
  /** Live-region texts. */
  announce: {
    pickedUp: (task: Task, zone: Z) => string;
    over: (zone: Z) => string;
    dropped: (task: Task, zone: Z) => string;
    cancelled: (task: Task, zone: Z) => string;
  };
  /** A drop on another zone (the caller writes it, optimistically). */
  onDrop: (task: Task, zone: Z) => void;
  /** The keyboard moved the held card over `zone` (e.g. to switch a phone tab). */
  onOver?: (zone: Z) => void;
}

/**
 * Moving task cards between zones (ADR-0043, shared by the kanban board and, since P4-08 /
 * ADR-0046, the Eisenhower matrix):
 *
 * - **Pointer**: drag the card's handle (native pointer events with pointer capture, no library);
 *   the zone under the pointer (`document.elementsFromPoint`) receives the drop.
 * - **Keyboard**: Space/Enter on the handle picks the card up, `step` keys choose a zone, Space/
 *   Enter drops, Escape (or leaving the handle) cancels. Each step is announced in a polite live
 *   region. After a drop the handle gets focus back **inside the target zone** (the card remounts
 *   there once the optimistic update lands; its old copy can still be mounted right after the drop).
 *
 * Touch users get the card's "Move to…" menu instead.
 */
export function useCardMove<Z extends string>(options: CardMoveOptions<Z>) {
  const { zones, zoneAttr, handleAttr, zoneOf, step, announce, onDrop, onOver } = options;
  const [carry, setCarry] = useState<CardCarry<Z> | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const start = useRef<{ x: number; y: number; taskId: string } | null>(null);
  const refocus = useRef<{ taskId: string; zone: Z } | null>(null);

  useEffect(() => {
    const target = refocus.current;
    if (target === null) return;
    const handle = document.querySelector<HTMLElement>(
      `[data-${zoneAttr}="${target.zone}"] [data-${handleAttr}="${CSS.escape(target.taskId)}"]`,
    );
    if (handle) {
      handle.focus();
      refocus.current = null;
    }
  });

  const drop = (task: Task, target: Z) => {
    setCarry(null);
    const from = zoneOf(task);
    if (target === from) {
      setAnnouncement(announce.cancelled(task, from));
      return;
    }
    refocus.current = { taskId: task.id, zone: target };
    setAnnouncement(announce.dropped(task, target));
    onDrop(task, target);
  };

  const cancel = (task: Task) => {
    setCarry(null);
    setAnnouncement(announce.cancelled(task, zoneOf(task)));
  };

  const zoneAt = (x: number, y: number): Z | null => {
    const key = zoneAttr.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    for (const el of document.elementsFromPoint(x, y)) {
      const value = (el as HTMLElement).dataset?.[key];
      if (value && (zones as readonly string[]).includes(value)) return value as Z;
    }
    return null;
  };

  const onKeyDown = (task: Task, event: KeyboardEvent<HTMLElement>) => {
    const held = carry?.taskId === task.id && carry.mode === 'keyboard' ? carry : null;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (held) {
        drop(task, held.over);
      } else {
        const from = zoneOf(task);
        setCarry({ taskId: task.id, from, over: from, mode: 'keyboard', dx: 0, dy: 0 });
        setAnnouncement(announce.pickedUp(task, from));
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
    if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
    }
    const next = step(held.over, event.key);
    if (next) {
      setCarry({ ...held, over: next });
      onOver?.(next);
      setAnnouncement(announce.over(next));
    }
  };

  const onPointerDown = (task: Task, event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    start.current = { x: event.clientX, y: event.clientY, taskId: task.id };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (task: Task, event: PointerEvent<HTMLElement>) => {
    const from = start.current;
    if (!from || from.taskId !== task.id) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (carry?.mode !== 'pointer' && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    const zone = zoneOf(task);
    const over = zoneAt(event.clientX, event.clientY) ?? carry?.over ?? zone;
    if (carry?.mode !== 'pointer') setAnnouncement(announce.pickedUp(task, zone));
    setCarry({ taskId: task.id, from: zone, over, mode: 'pointer', dx, dy });
  };

  const onPointerUp = (task: Task, event: PointerEvent<HTMLElement>) => {
    const from = start.current;
    start.current = null;
    if (!from || carry?.mode !== 'pointer') return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    drop(task, zoneAt(event.clientX, event.clientY) ?? carry.over);
  };

  const onPointerCancel = (task: Task) => {
    start.current = null;
    if (carry?.mode === 'pointer') cancel(task);
  };

  /** Event props of a card's handle (spread onto the `<button>`). */
  const handleProps = (task: Task) => {
    const moving = carry?.taskId === task.id ? carry : null;
    return {
      'aria-pressed': moving?.mode === 'keyboard',
      [`data-${handleAttr}`]: task.id,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => onKeyDown(task, event),
      onBlur: () => {
        if (moving?.mode === 'keyboard') cancel(task);
      },
      onPointerDown: (event: PointerEvent<HTMLElement>) => onPointerDown(task, event),
      onPointerMove: (event: PointerEvent<HTMLElement>) => onPointerMove(task, event),
      onPointerUp: (event: PointerEvent<HTMLElement>) => onPointerUp(task, event),
      onPointerCancel: () => onPointerCancel(task),
    };
  };

  return { carry, announcement, handleProps };
}
