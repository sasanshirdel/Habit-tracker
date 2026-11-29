'use client';

import type { HabitWeekRow } from '@habit/shared-types';
import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@habit/ui';
import {
  ArchiveIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FlameIcon,
  PencilIcon,
  Trash2Icon,
} from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { memo } from 'react';
import { colorClassesOf } from '@/lib/habits/format';
import { habitIconOf } from '@/lib/habits/icons';
import type { CellChange } from '@/lib/habits/optimistic';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { DayCell } from './day-cell';

export type RowAction = 'edit' | 'archive' | 'delete';

export interface HabitRowProps {
  row: HabitWeekRow;
  rowIndex: number;
  /** Column (0 = actions, 1..7 = days) holding the grid's tab stop, or `null` for none here. */
  activeColumn: number | null;
  dateLabels: readonly string[];
  locale: Locale;
  onCheckIn: (change: CellChange) => void;
  onAction: (action: RowAction, row: HabitWeekRow) => void;
}

/** The frequency period shown in the stats: today's, else the last one of the week. */
function shownPeriod(row: HabitWeekRow) {
  if (row.periods.length === 0) return null;
  const today = row.days.find((d) => d.timing === 'today' && d.period !== null);
  return row.periods[today?.period ?? row.periods.length - 1] ?? null;
}

/**
 * One habit's row of the weekly matrix (backlog P3-07). Memoised: a check-in re-renders only its
 * own row (TanStack Query keeps the other rows' objects), so 40+ habits stay responsive.
 */
export const HabitRow = memo(function HabitRow({
  row,
  rowIndex,
  activeColumn,
  dateLabels,
  locale,
  onCheckIn,
  onAction,
}: HabitRowProps) {
  const t = useTranslations('habits');
  const format = useFormatter();
  const { habit } = row;
  const Icon = habitIconOf(habit.icon);
  const color = colorClassesOf(habit.color);
  const period = shownPeriod(row);
  const rate = row.recent.rate;

  return (
    <tr data-habit-row={habit.id} className="border-b border-border last:border-b-0">
      <th scope="row" className="sticky start-0 z-10 bg-surface px-2 py-1.5 text-start font-normal">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={cn('h-8 w-1 shrink-0 rounded-full', color.bg)} />
          <span
            aria-hidden="true"
            className={cn(
              'hidden size-8 shrink-0 items-center justify-center rounded-md border-2 sm:inline-flex',
              color.border,
            )}
          >
            <Icon className="size-4 text-text-primary" />
          </span>
          <span className="min-w-0 flex-1">
            {/* Mouse/touch shortcut to the detail page; keyboard users open it from the row's
                menu, so the grid keeps one tab stop (P3-09). */}
            <Link
              href={`/habits/${habit.id}`}
              tabIndex={-1}
              data-habit-link={habit.id}
              className="block truncate text-sm font-medium text-text-primary hover:underline"
              title={habit.name}
            >
              {habit.name}
            </Link>
            <span className="block truncate text-xs text-text-secondary">
              {t(`types.${habit.type}`)}
            </span>
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              data-cell={`${rowIndex}:0`}
              tabIndex={activeColumn === 0 ? 0 : -1}
              aria-label={t('row.actions', { habit: habit.name })}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-text-secondary outline-none hover:bg-surface-secondary hover:text-text-primary focus-visible:ring-[3px] focus-visible:ring-accent/60"
            >
              <EllipsisIcon aria-hidden="true" className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem asChild>
                <Link href={`/habits/${habit.id}`} data-habit-open={habit.id}>
                  <ExternalLinkIcon aria-hidden="true" />
                  {t('row.open', { habit: habit.name })}
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onAction('edit', row)}>
                <PencilIcon aria-hidden="true" />
                {t('row.edit')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onAction('archive', row)}>
                <ArchiveIcon aria-hidden="true" />
                {t('row.archive')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="danger" onSelect={() => onAction('delete', row)}>
                <Trash2Icon aria-hidden="true" />
                {t('row.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </th>
      {row.days.map((day, i) => (
        <td key={day.date} className="px-0.5 py-1.5 text-center">
          <DayCell
            row={row}
            index={i}
            tabbable={activeColumn === i + 1}
            coordinates={`${rowIndex}:${i + 1}`}
            locale={locale}
            dateLabel={dateLabels[i] ?? day.date}
            onCheckIn={onCheckIn}
          />
        </td>
      ))}
      <td className="px-3 py-1.5 text-end text-sm whitespace-nowrap text-text-secondary">
        <div className="flex flex-col items-end gap-0.5">
          <span
            className="inline-flex items-center gap-1 text-text-primary"
            data-streak={row.currentStreak.length}
          >
            <FlameIcon aria-hidden="true" className="size-3.5 text-accent" />
            <span className="sr-only">{t('stats.streakLabel')}</span>
            {row.habit.type === 'frequency'
              ? t('stats.streakPeriods', { count: row.currentStreak.length })
              : t('stats.streakDays', { count: row.currentStreak.length })}
          </span>
          <span className="text-xs">
            {period
              ? t('stats.period', {
                  done: format.number(Math.min(period.completed, period.target)),
                  target: format.number(period.target),
                  kind: period.kind,
                })
              : rate === null
                ? t('stats.noRate')
                : t('stats.rate', { rate: format.number(rate, 'percent') })}
          </span>
        </div>
      </td>
    </tr>
  );
});
