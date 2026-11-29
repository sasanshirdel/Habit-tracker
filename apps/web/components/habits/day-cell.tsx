'use client';

import type { HabitDayStatus, HabitWeekRow } from '@habit/shared-types';
import { Button, cn, Input, Label, Popover, PopoverContent, PopoverTrigger } from '@habit/ui';
import {
  CheckIcon,
  CircleDashedIcon,
  CircleIcon,
  DotIcon,
  MinusIcon,
  PauseIcon,
  SkipForwardIcon,
  XIcon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { memo, useId, useState, type FormEvent } from 'react';
import { durationInputText, formatDuration, parseAmount, parseDuration } from '@/lib/habits/format';
import { isEditableDay, toggleChange, type CellChange } from '@/lib/habits/optimistic';
import type { Locale } from '@/lib/i18n/config';

/** What a cell shows: the API status, or "upcoming" / "not tracked" for days a tap cannot change. */
export type CellLook = HabitDayStatus['status'] | 'progress' | 'upcoming' | 'untracked';

export function cellLookOf(day: HabitDayStatus): CellLook {
  if (day.scheduleState === 'inactive') return 'untracked';
  if (day.timing === 'future') return day.status === 'due' ? 'upcoming' : day.status;
  if (day.status === 'due' && day.progress?.partial) return 'progress';
  return day.status;
}

export const LOOK_CLASSES: Record<CellLook, string> = {
  completed: 'border-accent bg-accent text-accent-foreground',
  progress: 'border-accent/70 bg-accent/15 text-text-primary',
  missed: 'border-danger/70 bg-danger/10 text-danger',
  due: 'border-border-strong bg-surface text-text-secondary',
  skipped: 'border-dashed border-border-strong bg-surface-secondary text-text-secondary',
  paused: 'border-border bg-surface-secondary text-text-secondary',
  not_scheduled: 'border-transparent bg-transparent text-text-secondary/70',
  upcoming: 'border-dashed border-border bg-transparent text-text-secondary/80',
  untracked: 'border-transparent bg-transparent text-text-secondary/50',
};

export function LookIcon({ look }: { look: CellLook }) {
  const props = { 'aria-hidden': true, className: 'size-4' } as const;
  switch (look) {
    case 'completed':
      return <CheckIcon {...props} strokeWidth={3} />;
    case 'missed':
      return <XIcon {...props} strokeWidth={2.5} />;
    case 'skipped':
      return <SkipForwardIcon {...props} />;
    case 'paused':
      return <PauseIcon {...props} />;
    case 'not_scheduled':
      return <DotIcon {...props} />;
    case 'upcoming':
      return <CircleDashedIcon {...props} />;
    case 'untracked':
      return <MinusIcon {...props} />;
    default:
      return <CircleIcon {...props} />;
  }
}

/** Is the habit answered with yes/no (one tap) rather than an amount? */
export function isYesNo(row: HabitWeekRow): boolean {
  return row.habit.type === 'binary' || row.habit.type === 'frequency';
}

function targetOf(row: HabitWeekRow, day: HabitDayStatus) {
  const version =
    row.versions.find((v) => v.id === day.versionId) ??
    row.versions.find((v) => v.id === row.currentVersionId);
  return version?.target ?? null;
}

export interface DayCellProps {
  row: HabitWeekRow;
  index: number;
  /** Roving tabindex: the one cell of the grid in the Tab order. */
  tabbable: boolean;
  /** `data-cell` coordinates for keyboard navigation (`row:column`). */
  coordinates: string;
  locale: Locale;
  dateLabel: string;
  onCheckIn: (change: CellChange) => void;
}

/**
 * One day of one habit (backlog P3-07): the status as an icon, a colour and an accessible name
 * (never colour alone). Yes/no habits toggle with one tap (Enter/Space); amount habits open a
 * popover with the value in the habit's unit (durations as h:mm), Skip and Clear. Future days and
 * days the habit is not tracked are focusable but inert (`aria-disabled`), so arrow keys still
 * cross them.
 */
export const DayCell = memo(function DayCell({
  row,
  index,
  tabbable,
  coordinates,
  locale,
  dateLabel,
  onCheckIn,
}: DayCellProps) {
  const t = useTranslations('habits');
  const day = row.days[index]!;
  const look = cellLookOf(day);
  const editable = isEditableDay(day);
  const yesNo = isYesNo(row);
  const [open, setOpen] = useState(false);

  const valueText = valueLabel(row, day, locale, t);
  const statusText = t(`status.${look}`);
  const label = [row.habit.name, dateLabel, statusText, valueText].filter(Boolean).join(', ');
  const shown = !yesNo && day.record?.value !== null && day.record?.value !== undefined;

  const className = cn(
    'relative inline-flex size-11 items-center justify-center rounded-md border text-xs font-semibold tabular-nums transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-accent/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background',
    LOOK_CLASSES[look],
    editable ? 'cursor-pointer hover:border-accent' : 'cursor-not-allowed',
  );
  const content = (
    <>
      {shown ? (
        <span className="max-w-full truncate px-0.5" aria-hidden="true">
          {compactValue(row, day.record!.value!, locale)}
        </span>
      ) : (
        <LookIcon look={look} />
      )}
      {look === 'progress' && day.progress ? (
        <span
          aria-hidden="true"
          className="absolute inset-x-1 bottom-1 h-0.5 overflow-hidden rounded-full bg-border"
        >
          <span
            className="block h-full bg-accent"
            style={{ inlineSize: `${Math.min(100, day.progress.percent)}%` }}
          />
        </span>
      ) : null}
    </>
  );
  const common = {
    type: 'button' as const,
    'data-cell': coordinates,
    'data-status': look,
    'data-date': day.date,
    tabIndex: tabbable ? 0 : -1,
    'aria-label': label,
    'aria-disabled': editable ? undefined : true,
    className,
  };

  if (yesNo) {
    const done = day.record !== null && !day.record.skipped && (day.record.value ?? 0) >= 1;
    return (
      <button
        {...common}
        aria-pressed={editable ? done : undefined}
        onClick={() => {
          if (editable) onCheckIn(toggleChange(row, day));
        }}
      >
        {content}
      </button>
    );
  }

  return (
    <Popover open={open} onOpenChange={(next) => setOpen(editable && next)}>
      <PopoverTrigger asChild>
        <button {...common} aria-haspopup="dialog">
          {content}
        </button>
      </PopoverTrigger>
      {open ? (
        <PopoverContent aria-label={t('editor.title', { habit: row.habit.name, day: dateLabel })}>
          <ValueEditor
            row={row}
            day={day}
            locale={locale}
            dateLabel={dateLabel}
            onDone={(change) => {
              setOpen(false);
              if (change) onCheckIn(change);
            }}
          />
        </PopoverContent>
      ) : null}
    </Popover>
  );
});

type Translate = ReturnType<typeof useTranslations<'habits'>>;

function formatAmount(value: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
    maximumFractionDigits: 3,
  }).format(value);
}

/** A recorded value in the cell's few pixels: `1:30`, `12`, `2.5`. */
function compactValue(row: HabitWeekRow, value: number, locale: Locale): string {
  if (row.habit.type === 'duration') return formatDuration(value, locale);
  return formatAmount(value, locale);
}

/** The value part of a cell's accessible name: "4 of 8 glasses", "0:45 of 1:00". */
export function valueLabel(
  row: HabitWeekRow,
  day: HabitDayStatus,
  locale: Locale,
  t: Translate,
): string | null {
  if (isYesNo(row) || !day.record || day.record.value === null) return null;
  const target = targetOf(row, day);
  const fmt = (v: number) =>
    row.habit.type === 'duration' ? formatDuration(v, locale) : formatAmount(v, locale);
  const unit = row.habit.unit ?? (row.habit.type === 'negative' ? t('units.lapses') : '');
  const value = fmt(day.record.value);
  if (!target) return [value, unit].filter(Boolean).join(' ');
  return t(target.comparison === 'at_most' ? 'value.ofAtMost' : 'value.ofTarget', {
    value,
    target: fmt(target.value),
    unit,
  }).trim();
}

/**
 * The form of an amount habit's day (the matrix's popover; the bottom sheet on phones, P3-08): the value (h:mm for durations, localized digits
 * accepted), the target as a hint, Save, Skip (scheduled days only) and Clear (when recorded).
 */
export function ValueEditor({
  row,
  day,
  locale,
  dateLabel,
  onDone,
  touch = false,
}: {
  row: HabitWeekRow;
  day: HabitDayStatus;
  locale: Locale;
  dateLabel: string;
  onDone: (change: CellChange | null) => void;
  /** Phone sheet: 44 px controls (WCAG 2.5.5) instead of the popover's compact ones. */
  touch?: boolean;
}) {
  const size = touch ? 'lg' : 'sm';
  const t = useTranslations('habits');
  const id = useId();
  const duration = row.habit.type === 'duration';
  const recorded = day.record?.value ?? null;
  const [text, setText] = useState(
    recorded === null ? '' : duration ? durationInputText(recorded) : String(recorded),
  );
  const [error, setError] = useState<string | null>(null);
  const target = targetOf(row, day);
  const unit = row.habit.unit ?? (row.habit.type === 'negative' ? t('units.lapses') : null);
  const canSkip =
    (day.scheduleState === 'due' || day.scheduleState === 'flexible') && !day.record?.skipped;
  const base = { habitId: row.habit.id, date: day.date };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = duration ? parseDuration(text) : parseAmount(text);
    const whole = duration || row.habit.type === 'negative';
    if (value === null || (whole && !Number.isInteger(value)) || value > 1_000_000) {
      setError(duration ? t('editor.invalidDuration') : t('editor.invalidNumber'));
      return;
    }
    if (duration && value > 86_400) {
      setError(t('editor.invalidDuration'));
      return;
    }
    onDone({ ...base, action: 'set', value });
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-3" data-value-editor="">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-text-primary">{row.habit.name}</p>
        <p className="text-xs text-text-secondary">{dateLabel}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-value`}>
          {duration
            ? t('editor.duration')
            : unit
              ? t('editor.amountIn', { unit })
              : t('editor.amount')}
        </Label>
        <Input
          id={`${id}-value`}
          autoFocus
          inputMode={duration ? 'text' : 'decimal'}
          dir="ltr"
          className={cn('text-start', touch && 'h-11')}
          value={text}
          placeholder={duration ? 'h:mm' : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
        />
        <p id={`${id}-hint`} className="text-xs text-text-secondary">
          {target
            ? t(target.comparison === 'at_most' ? 'editor.targetAtMost' : 'editor.targetAtLeast', {
                target: duration
                  ? formatDuration(target.value, locale)
                  : formatAmount(target.value, locale),
                unit: unit ?? '',
              }).trim()
            : null}
          {duration ? ` ${t('editor.durationHint')}` : null}
        </p>
        {error ? (
          <p id={`${id}-error`} className="text-xs text-danger" data-slot="field-error">
            {error}
          </p>
        ) : null}
      </div>
      <div className={cn('flex flex-wrap gap-2', touch && '[&>button]:flex-1')}>
        <Button type="submit" size={size}>
          {t('editor.save')}
        </Button>
        {canSkip ? (
          <Button
            type="button"
            size={size}
            variant="outline"
            onClick={() => onDone({ ...base, action: 'skip' })}
          >
            {t('editor.skip')}
          </Button>
        ) : null}
        {day.record ? (
          <Button
            type="button"
            size={size}
            variant="ghost"
            onClick={() => onDone({ ...base, action: 'clear' })}
          >
            {t('editor.clear')}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
