'use client';

import type { HabitWeekRow } from '@habit/shared-types';
import {
  cn,
  Dialog,
  DialogContent,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@habit/ui';
import {
  ArchiveIcon,
  EllipsisVerticalIcon,
  EraserIcon,
  FlameIcon,
  PencilIcon,
  SkipForwardIcon,
  Trash2Icon,
} from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { memo, useState } from 'react';
import { colorClassesOf, formatDuration } from '@/lib/habits/format';
import { habitIconOf } from '@/lib/habits/icons';
import { periodOfDay } from '@/lib/habits/mobile';
import { isEditableDay, toggleChange, type CellChange } from '@/lib/habits/optimistic';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { cellLookOf, isYesNo, LOOK_CLASSES, LookIcon, ValueEditor, valueLabel } from './day-cell';
import type { RowAction } from './habit-row';

const MENU_ITEM = 'min-h-11';

export interface HabitCardProps {
  row: HabitWeekRow;
  /** The selected day of the week (0..6). */
  index: number;
  dateLabel: string;
  locale: Locale;
  onCheckIn: (change: CellChange) => void;
  onAction: (action: RowAction, row: HabitWeekRow) => void;
}

/**
 * One habit on the selected day (backlog P3-08, ADR-0036): colour and icon, name, the day's status
 * in words (never colour alone), one 48 px button — a toggle for yes/no habits, the value sheet
 * for amounts — the streak with the 30-day rate or the frequency period's progress, a mini-week of
 * seven status dots, and a menu with Skip / Clear for the day and Edit / Archive / Delete. Reuses
 * the matrix's status model, optimistic check-ins and value editor (the sheet is a bottom-anchored
 * dialog with 44 px controls).
 */
export const HabitCard = memo(function HabitCard({
  row,
  index,
  dateLabel,
  locale,
  onCheckIn,
  onAction,
}: HabitCardProps) {
  const t = useTranslations('habits');
  const format = useFormatter();
  const [sheet, setSheet] = useState(false);
  const { habit } = row;
  const day = row.days[index]!;
  const look = cellLookOf(day);
  const editable = isEditableDay(day);
  const yesNo = isYesNo(row);
  const Icon = habitIconOf(habit.icon);
  const color = colorClassesOf(habit.color);
  const period = periodOfDay(row, index);
  const rate = row.recent.rate;
  const value = valueLabel(row, day, locale, t);
  const done = day.record !== null && !day.record.skipped && (day.record.value ?? 0) >= 1;
  const canSkip =
    editable &&
    (day.scheduleState === 'due' || day.scheduleState === 'flexible') &&
    !day.record?.skipped;
  const canClear = editable && day.record !== null;
  const recorded = !yesNo && day.record?.value !== null && day.record?.value !== undefined;
  const base = { habitId: habit.id, date: day.date };

  const actionClass = cn(
    'relative inline-flex size-12 shrink-0 items-center justify-center rounded-full border-2 text-sm font-semibold tabular-nums outline-none focus-visible:ring-[3px] focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:transition-colors',
    LOOK_CLASSES[look],
    editable ? 'cursor-pointer' : 'cursor-not-allowed',
  );
  const common = {
    type: 'button' as const,
    'data-card-action': yesNo ? 'toggle' : 'record',
    'data-status': look,
    'data-date': day.date,
    'aria-disabled': editable ? undefined : true,
    'aria-describedby': `card-status-${habit.id}`,
    className: actionClass,
  };

  return (
    <li
      data-habit-card={habit.id}
      className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-3"
    >
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className={cn('h-10 w-1 shrink-0 rounded-full', color.bg)} />
        <span
          aria-hidden="true"
          className={cn(
            'inline-flex size-10 shrink-0 items-center justify-center rounded-lg border-2',
            color.border,
          )}
        >
          <Icon className="size-5 text-text-primary" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-medium text-text-primary" title={habit.name}>
            {/* The name opens the detail page (P3-09); 44 px tall like every control here. */}
            <Link
              href={`/habits/${habit.id}`}
              data-habit-link={habit.id}
              className="-my-2.5 flex min-h-11 items-center underline-offset-4 hover:underline"
            >
              <span className="truncate">{habit.name}</span>
            </Link>
          </h3>
          <p
            id={`card-status-${habit.id}`}
            className="line-clamp-2 text-sm text-text-secondary"
            data-card-status={look}
          >
            {[t(`status.${look}`), value].filter(Boolean).join(' · ')}
          </p>
        </div>
        {yesNo ? (
          <button
            {...common}
            aria-pressed={editable ? done : undefined}
            aria-label={t('mobile.markDone', { habit: habit.name })}
            onClick={() => {
              if (editable) onCheckIn(toggleChange(row, day));
            }}
          >
            <LookIcon look={look} />
          </button>
        ) : (
          <button
            {...common}
            aria-haspopup="dialog"
            aria-label={t('mobile.record', { habit: habit.name })}
            onClick={() => {
              if (editable) setSheet(true);
            }}
          >
            {recorded ? (
              <span aria-hidden="true" className="max-w-full truncate px-1 text-xs">
                {habit.type === 'duration'
                  ? formatDuration(day.record!.value!, locale)
                  : format.number(day.record!.value!, { maximumFractionDigits: 1 })}
              </span>
            ) : (
              <LookIcon look={look} />
            )}
            {look === 'progress' && day.progress ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 48 48"
                className="pointer-events-none absolute -inset-0.5 size-12 -rotate-90 rtl:scale-x-[-1]"
              >
                <circle
                  cx="24"
                  cy="24"
                  r="22"
                  fill="none"
                  strokeWidth="3"
                  className="stroke-accent"
                  pathLength={100}
                  strokeDasharray={`${Math.min(100, day.progress.percent)} 100`}
                />
              </svg>
            ) : null}
          </button>
        )}
      </div>

      <div className="flex items-center gap-2 ps-4">
        <p className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-secondary">
          <span
            className="inline-flex items-center gap-1 text-text-primary"
            data-streak={row.currentStreak.length}
          >
            <FlameIcon aria-hidden="true" className="size-3.5 text-accent" />
            <span className="sr-only">{t('stats.streakLabel')}</span>
            {habit.type === 'frequency'
              ? t('stats.streakPeriods', { count: row.currentStreak.length })
              : t('stats.streakDays', { count: row.currentStreak.length })}
          </span>
          <span data-card-progress="">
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
        </p>
        <span aria-hidden="true" className="flex shrink-0 items-center gap-1" data-mini-week="">
          {row.days.map((d, i) => (
            <span
              key={d.date}
              className={cn(
                'size-2.5 rounded-full border',
                LOOK_CLASSES[cellLookOf(d)],
                i === index && 'outline-2 outline-offset-1 outline-text-secondary',
              )}
            />
          ))}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t('mobile.options', { habit: habit.name })}
            data-card-menu=""
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-text-secondary outline-none hover:bg-surface-secondary hover:text-text-primary focus-visible:ring-[3px] focus-visible:ring-accent/60"
          >
            <EllipsisVerticalIcon aria-hidden="true" className="size-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canSkip ? (
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => onCheckIn({ ...base, action: 'skip' })}
              >
                <SkipForwardIcon aria-hidden="true" />
                {t('mobile.skip')}
              </DropdownMenuItem>
            ) : null}
            {canClear ? (
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => onCheckIn({ ...base, action: 'clear' })}
              >
                <EraserIcon aria-hidden="true" />
                {t('mobile.clear')}
              </DropdownMenuItem>
            ) : null}
            {canSkip || canClear ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem className={MENU_ITEM} onSelect={() => onAction('edit', row)}>
              <PencilIcon aria-hidden="true" />
              {t('row.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} onSelect={() => onAction('archive', row)}>
              <ArchiveIcon aria-hidden="true" />
              {t('row.archive')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={MENU_ITEM}
              variant="danger"
              onSelect={() => onAction('delete', row)}
            >
              <Trash2Icon aria-hidden="true" />
              {t('row.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {yesNo ? null : (
        <Dialog open={sheet} onOpenChange={setSheet}>
          {sheet ? (
            <DialogContent
              aria-describedby={undefined}
              closeLabel={t('form.close')}
              data-value-sheet=""
              className="top-auto bottom-0 max-w-none translate-y-0 rounded-b-none border-x-0 border-b-0 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:max-w-none data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100 motion-safe:data-[state=open]:slide-in-from-bottom-4 motion-reduce:animate-none"
            >
              <DialogTitle className="sr-only">
                {t('editor.title', { habit: habit.name, day: dateLabel })}
              </DialogTitle>
              <ValueEditor
                row={row}
                day={day}
                locale={locale}
                dateLabel={dateLabel}
                touch
                onDone={(change) => {
                  setSheet(false);
                  if (change) onCheckIn(change);
                }}
              />
            </DialogContent>
          ) : null}
        </Dialog>
      )}
    </li>
  );
});
