'use client';

import type { CalendarSystem } from '@habit/localization';
import type { HabitWeek, HabitWeekRow } from '@habit/shared-types';
import { cn } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { dayHeader, longDate, weekDates } from '@/lib/habits/format';
import { isEditableDay, type CellChange } from '@/lib/habits/optimistic';
import { getDirection, type Locale } from '@/lib/i18n/config';
import { HabitRow, type RowAction } from './habit-row';

/** Columns of the keyboard grid: 0 = the row's actions button, 1..7 = the days. */
const FIRST_COLUMN = 0;
const LAST_COLUMN = 7;

interface Position {
  row: number;
  column: number;
}

/**
 * The next grid position for a key, or `null` when the key does not move. Arrow keys follow the
 * screen: in RTL the days run right to left, so → moves to the previous column and ← to the next
 * one. Home/End go to the row's first/last column (with Ctrl: the first/last row too).
 */
export function nextPosition(
  key: string,
  from: Position,
  rows: number,
  dir: 'ltr' | 'rtl',
  ctrl = false,
): Position | null {
  const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
  const backward = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
  const clampRow = (r: number) => Math.max(0, Math.min(rows - 1, r));
  const clampColumn = (c: number) => Math.max(FIRST_COLUMN, Math.min(LAST_COLUMN, c));
  switch (key) {
    case forward:
      return { row: from.row, column: clampColumn(from.column + 1) };
    case backward:
      return { row: from.row, column: clampColumn(from.column - 1) };
    case 'ArrowDown':
      return { row: clampRow(from.row + 1), column: from.column };
    case 'ArrowUp':
      return { row: clampRow(from.row - 1), column: from.column };
    case 'Home':
      return { row: ctrl ? 0 : from.row, column: FIRST_COLUMN };
    case 'End':
      return { row: ctrl ? rows - 1 : from.row, column: LAST_COLUMN };
    case 'PageDown':
      return { row: clampRow(from.row + 5), column: from.column };
    case 'PageUp':
      return { row: clampRow(from.row - 5), column: from.column };
    default:
      return null;
  }
}

function parseCell(element: EventTarget | null): Position | null {
  if (!(element instanceof HTMLElement)) return null;
  const value = element.dataset.cell;
  if (!value) return null;
  const [row, column] = value.split(':').map(Number);
  return Number.isInteger(row) && Number.isInteger(column) ? { row: row!, column: column! } : null;
}

/**
 * The weekly matrix (backlog P3-07, ADR-0035): rows = habits, columns = the week's days in the
 * user's week start and calendar. A WAI-ARIA grid with one tab stop (roving tabindex): arrows move
 * between cells (mirrored in RTL), Home/End and Ctrl+Home/End jump, Enter/Space toggle or open the
 * value editor, `S` skips and Delete/Backspace clears a day; Escape closes an editor and focus
 * returns to its cell.
 */
export function HabitMatrix({
  week,
  calendar,
  labelledBy,
  onCheckIn,
  onAction,
}: {
  week: HabitWeek;
  calendar: CalendarSystem;
  labelledBy: string;
  onCheckIn: (change: CellChange) => void;
  onAction: (action: RowAction, row: HabitWeekRow) => void;
}) {
  const t = useTranslations('habits');
  const locale = useLocale() as Locale;
  const dir = getDirection(locale);
  const tableRef = useRef<HTMLTableElement>(null);
  const [active, setActive] = useState<Position>({ row: 0, column: 1 });
  const rows = week.habits;
  const current: Position = {
    row: Math.min(active.row, Math.max(0, rows.length - 1)),
    column: active.column,
  };

  const dates = useMemo(() => weekDates(week.from), [week.from]);
  const headers = useMemo(
    () => dates.map((date) => ({ date, ...dayHeader(date, locale, calendar) })),
    [dates, locale, calendar],
  );
  const dateLabels = useMemo(
    () => dates.map((date) => longDate(date, locale, calendar)),
    [dates, locale, calendar],
  );

  const focusCell = useCallback((position: Position) => {
    const target = tableRef.current?.querySelector<HTMLElement>(
      `[data-cell="${position.row}:${position.column}"]`,
    );
    target?.focus();
    setActive(position);
  }, []);

  const onKeyDownCapture = (event: KeyboardEvent<HTMLTableElement>) => {
    const from = parseCell(event.target);
    if (!from || event.altKey || event.metaKey) return;
    const next = nextPosition(event.key, from, rows.length, dir, event.ctrlKey);
    if (next) {
      // Captured before the cell's own handlers (a menu button would open on ArrowDown).
      event.preventDefault();
      event.stopPropagation();
      focusCell(next);
      return;
    }
    if (from.column < 1 || event.ctrlKey) return;
    const row = rows[from.row];
    const day = row?.days[from.column - 1];
    if (!row || !day || !isEditableDay(day)) return;
    const key = event.key.toLowerCase();
    if (key === 's' && (day.scheduleState === 'due' || day.scheduleState === 'flexible')) {
      event.preventDefault();
      onCheckIn({ habitId: row.habit.id, date: day.date, action: 'skip' });
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && day.record) {
      event.preventDefault();
      onCheckIn({ habitId: row.habit.id, date: day.date, action: 'clear' });
    }
  };

  return (
    <div
      className="relative overflow-x-auto rounded-lg border border-border bg-surface"
      data-matrix-scroll=""
    >
      <table
        ref={tableRef}
        role="grid"
        aria-labelledby={labelledBy}
        aria-rowcount={rows.length + 1}
        aria-colcount={9}
        data-habit-matrix=""
        data-rows={rows.length}
        className="w-full min-w-[46rem] border-collapse"
        onKeyDownCapture={onKeyDownCapture}
        onFocusCapture={(event) => {
          const position = parseCell(event.target);
          if (position && (position.row !== active.row || position.column !== active.column)) {
            setActive(position);
          }
        }}
      >
        <thead>
          <tr className="border-b border-border">
            <th
              scope="col"
              className="sticky start-0 z-10 w-40 min-w-36 bg-surface px-3 py-2 text-start text-xs font-medium text-text-secondary sm:w-56 sm:min-w-44"
            >
              {t('matrix.habit')}
            </th>
            {headers.map((header, i) => {
              const isToday = header.date === week.today;
              return (
                <th
                  key={header.date}
                  scope="col"
                  abbr={dateLabels[i]}
                  aria-label={dateLabels[i]}
                  className="w-12 px-0.5 py-2 text-center text-xs font-medium"
                  data-today={isToday || undefined}
                >
                  <span
                    className={cn(
                      'mx-auto flex w-11 flex-col items-center rounded-md py-1',
                      isToday ? 'bg-accent/15 text-text-primary' : 'text-text-secondary',
                    )}
                  >
                    <span>{header.weekday}</span>
                    <span className="text-sm font-semibold tabular-nums">{header.day}</span>
                  </span>
                </th>
              );
            })}
            <th scope="col" className="px-3 py-2 text-end text-xs font-medium text-text-secondary">
              {t('matrix.stats')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <HabitRow
              key={row.habit.id}
              row={row}
              rowIndex={index}
              activeColumn={current.row === index ? current.column : null}
              dateLabels={dateLabels}
              locale={locale}
              onCheckIn={onCheckIn}
              onAction={onAction}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
