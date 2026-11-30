'use client';

import type { CalendarSystem } from '@habit/localization';
import { TASK_REMINDERS_MAX, type RecurrenceRule, type TaskReminder } from '@habit/shared-types';
import { Button, Input, Label, NativeSelect } from '@habit/ui';
import { PlusIcon, RepeatIcon, Trash2Icon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { shortDate } from '@/lib/tasks/format';
import type { Locale } from '@/lib/i18n/config';
import {
  calendarParts,
  joinList,
  monthName,
  presetOf,
  presetRule,
  REPEAT_PRESETS,
  upcomingDates,
  weekdayName,
  weekOrder,
  type RepeatPreset,
} from '@/lib/tasks/recurrence';

const ORDINALS = [1, 2, 3, 4, 5, -1] as const;
type OrdinalKey = 'first' | 'second' | 'third' | 'fourth' | 'fifth' | 'last';
const ORDINAL_NAMES: Record<string, OrdinalKey> = {
  '1': 'first',
  '2': 'second',
  '3': 'third',
  '4': 'fourth',
  '5': 'fifth',
  '-1': 'last',
};
/** Message key of an ordinal (-2 … -5 read as "last" — the editor offers -1 only). */
const ordinalKey = (ordinal: number): OrdinalKey => ORDINAL_NAMES[String(ordinal)] ?? 'last';
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
const DAY_OPTIONS = [...Array.from({ length: 31 }, (_, i) => i + 1), -1];

type Translate = ReturnType<typeof useTranslations<'tasks.repeat'>>;

/** "Every 2 weeks on Monday and Thursday, 5 times" — the rule in words, in the user's calendar. */
export function describeRule(
  rule: RecurrenceRule,
  t: Translate,
  locale: Locale,
  calendar: CalendarSystem,
): string {
  const interval = rule.interval;
  const days = () =>
    joinList(
      (rule.monthDays ?? []).map((d) =>
        d === -1
          ? t('summary.lastDay')
          : d < 0
            ? t('summary.fromEnd', { monthDay: -d - 1 })
            : t('summary.dayN', { monthDay: d }),
      ),
      locale,
    );
  const nths = () =>
    joinList(
      (rule.ordinalWeekdays ?? []).map((o) =>
        t('summary.nth', {
          ordinal: t(`ordinals.${ordinalKey(o.ordinal)}`),
          weekday: weekdayName(o.weekday, locale),
        }),
      ),
      locale,
    );
  let text: string;
  switch (rule.frequency) {
    case 'daily':
      text = t('summary.daily', { interval });
      break;
    case 'weekly':
      text = t('summary.weekly', {
        interval,
        list: joinList(
          weekOrder(rule.weekStart)
            .filter((d) => rule.weekdays?.includes(d))
            .map((d) => weekdayName(d, locale)),
          locale,
        ),
      });
      break;
    case 'monthly':
      text = t('summary.monthly', { interval, list: rule.monthDays ? days() : nths() });
      break;
    case 'yearly':
      text = t('summary.yearly', {
        interval,
        month: monthName(rule.month ?? 1, locale, calendar),
        list: rule.monthDays ? days() : nths(),
      });
      break;
  }
  if (rule.count !== null) text = t('summary.withCount', { text, count: rule.count });
  if (rule.until !== null) {
    text = t('summary.withUntil', { text, until: shortDate(rule.until, locale, calendar) });
  }
  return text;
}

/**
 * Repeat editor (P4-05, ADR-0044): presets built from the anchor (due date, else start date) and
 * a custom editor — interval and frequency, weekdays, day of month or nth weekday, month, and the
 * end (never, after N times, on a date). Shows the rule in words and the next dates. Every control
 * is ≥ 44 px on phones; weekday toggles are buttons with `aria-pressed`.
 */
export function RepeatField({
  rule,
  anchor,
  hasDate,
  calendar,
  onChange,
  error,
  disabled,
}: {
  rule: RecurrenceRule | null;
  anchor: string;
  hasDate: boolean;
  calendar: CalendarSystem;
  onChange: (rule: RecurrenceRule | null) => void;
  error: string | undefined;
  disabled?: boolean;
}) {
  const t = useTranslations('tasks.repeat');
  const locale = useLocale() as Locale;
  const id = useId();
  // "Custom…" stays open even while the rule still matches a preset.
  const [customOpen, setCustomOpen] = useState(false);
  const matched = presetOf(rule, anchor, calendar);
  const preset: RepeatPreset = rule !== null && customOpen ? 'custom' : matched;
  const parts = calendarParts(anchor, calendar);
  const presetLabel = (value: RepeatPreset) => {
    const probe = presetRule(value, anchor, calendar);
    switch (value) {
      case 'weekly':
        return t('presets.weekly', { weekday: weekdayName(probe!.weekdays![0]!, locale) });
      case 'monthly_day':
        return t('presets.monthlyDay', { monthDay: parts.day });
      case 'monthly_weekday': {
        const o = probe!.ordinalWeekdays![0]!;
        return t('presets.monthlyWeekday', {
          ordinal: t(`ordinals.${ordinalKey(o.ordinal)}`),
          weekday: weekdayName(o.weekday, locale),
        });
      }
      case 'yearly':
        return t('presets.yearly', {
          monthDay: parts.day,
          month: monthName(parts.month, locale, calendar),
        });
      case 'weekdays':
        return calendar === 'solar_hijri' ? t('presets.workdaysIran') : t('presets.weekdays');
      default:
        return t(`presets.${value as 'none' | 'daily' | 'custom'}`);
    }
  };
  const set = (patch: Partial<RecurrenceRule>) => rule && onChange({ ...rule, ...patch });
  const upcoming = upcomingDates(rule, anchor);
  const describedBy = [`${id}-summary`, error ? `${id}-error` : null].filter(Boolean).join(' ');

  return (
    <fieldset className="flex flex-col gap-3" data-field="recurrence" disabled={disabled}>
      <legend className="sr-only">{t('label')}</legend>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-preset`} className="inline-flex items-center gap-1.5">
          <RepeatIcon aria-hidden="true" className="size-4" />
          {t('label')}
        </Label>
        <NativeSelect
          id={`${id}-preset`}
          name="recurrence"
          value={preset}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          data-repeat-preset=""
          onChange={(event) => {
            const value = event.target.value as RepeatPreset;
            setCustomOpen(value === 'custom');
            onChange(presetRule(value, anchor, calendar, rule));
          }}
        >
          {REPEAT_PRESETS.map((value) => (
            <option key={value} value={value}>
              {presetLabel(value)}
            </option>
          ))}
        </NativeSelect>
      </div>

      {rule && preset === 'custom' ? (
        <CustomRule rule={rule} set={set} calendar={calendar} anchorMonth={parts.month} />
      ) : null}

      {rule ? <EndField rule={rule} set={set} calendar={calendar} /> : null}

      <p id={`${id}-summary`} className="text-sm text-text-secondary" data-repeat-summary="">
        {rule
          ? hasDate
            ? `${describeRule(rule, t, locale, calendar)}${
                upcoming.length > 0
                  ? ` · ${t('next', {
                      list: joinList(
                        upcoming.map((d) => shortDate(d, locale, calendar)),
                        locale,
                      ),
                    })}`
                  : ''
              }`
            : t('needsDate')
          : t('hint')}
      </p>
      {error ? (
        <p id={`${id}-error`} className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function CustomRule({
  rule,
  set,
  calendar,
  anchorMonth,
}: {
  rule: RecurrenceRule;
  set: (patch: Partial<RecurrenceRule>) => void;
  calendar: CalendarSystem;
  anchorMonth: number;
}) {
  const t = useTranslations('tasks.repeat');
  const locale = useLocale() as Locale;
  const id = useId();
  const byWeekday = rule.ordinalWeekdays !== null;
  const firstDay = rule.monthDays?.[0] ?? 1;
  const nth = rule.ordinalWeekdays?.[0] ?? { weekday: 1, ordinal: 1 };
  const changeFrequency = (frequency: RecurrenceRule['frequency']) => {
    const keep = { interval: rule.interval, count: rule.count, until: rule.until };
    if (frequency === 'daily') {
      set({
        ...keep,
        frequency,
        weekdays: null,
        monthDays: null,
        ordinalWeekdays: null,
        month: null,
      });
    } else if (frequency === 'weekly') {
      set({
        ...keep,
        frequency,
        weekdays: rule.weekdays ?? [1],
        monthDays: null,
        ordinalWeekdays: null,
        month: null,
      });
    } else {
      set({
        ...keep,
        frequency,
        weekdays: null,
        monthDays: rule.monthDays ?? (rule.ordinalWeekdays ? null : [1]),
        ordinalWeekdays: rule.ordinalWeekdays,
        month: frequency === 'yearly' ? (rule.month ?? anchorMonth) : null,
      });
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border p-3" data-repeat-custom="">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-interval`}>{t('interval')}</Label>
          <Input
            id={`${id}-interval`}
            type="number"
            inputMode="numeric"
            min={1}
            max={365}
            dir="ltr"
            className="text-start"
            value={rule.interval}
            data-repeat-interval=""
            onChange={(event) => set({ interval: Math.max(1, Number(event.target.value) || 1) })}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-frequency`}>{t('frequency')}</Label>
          <NativeSelect
            id={`${id}-frequency`}
            value={rule.frequency}
            data-repeat-frequency=""
            onChange={(event) => changeFrequency(event.target.value as RecurrenceRule['frequency'])}
          >
            {FREQUENCIES.map((value) => (
              <option key={value} value={value}>
                {t(`units.${value}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>

      {rule.frequency === 'weekly' ? (
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-text-primary" id={`${id}-days`}>
            {t('onDays')}
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${id}-days`}>
            {weekOrder(rule.weekStart).map((day) => {
              const on = rule.weekdays?.includes(day) ?? false;
              return (
                <Button
                  key={day}
                  type="button"
                  variant={on ? 'primary' : 'outline'}
                  className="h-11 min-w-11 px-2 md:h-9"
                  aria-pressed={on}
                  aria-label={weekdayName(day, locale)}
                  data-repeat-weekday={day}
                  onClick={() => {
                    const current = rule.weekdays ?? [];
                    const next = on ? current.filter((d) => d !== day) : [...current, day];
                    if (next.length > 0) set({ weekdays: next.sort((a, b) => a - b) });
                  }}
                >
                  {weekdayName(day, locale, 'short')}
                </Button>
              );
            })}
          </div>
        </div>
      ) : null}

      {rule.frequency === 'monthly' || rule.frequency === 'yearly' ? (
        <div className="flex flex-col gap-3">
          {rule.frequency === 'yearly' ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-month`}>{t('month')}</Label>
              <NativeSelect
                id={`${id}-month`}
                value={rule.month ?? anchorMonth}
                onChange={(event) => set({ month: Number(event.target.value) })}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>
                    {monthName(m, locale, calendar)}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-mode`}>{t('monthMode')}</Label>
            <NativeSelect
              id={`${id}-mode`}
              value={byWeekday ? 'weekday' : 'day'}
              data-repeat-month-mode=""
              onChange={(event) =>
                event.target.value === 'weekday'
                  ? set({ monthDays: null, ordinalWeekdays: [nth] })
                  : set({ monthDays: [firstDay], ordinalWeekdays: null })
              }
            >
              <option value="day">{t('byDay')}</option>
              <option value="weekday">{t('byWeekday')}</option>
            </NativeSelect>
          </div>
          {byWeekday ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-ordinal`}>{t('ordinal')}</Label>
                <NativeSelect
                  id={`${id}-ordinal`}
                  value={nth.ordinal}
                  onChange={(event) =>
                    set({ ordinalWeekdays: [{ ...nth, ordinal: Number(event.target.value) }] })
                  }
                >
                  {ORDINALS.map((o) => (
                    <option key={o} value={o}>
                      {t(`ordinals.${ordinalKey(o)}`)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-weekday`}>{t('weekday')}</Label>
                <NativeSelect
                  id={`${id}-weekday`}
                  value={nth.weekday}
                  onChange={(event) =>
                    set({ ordinalWeekdays: [{ ...nth, weekday: Number(event.target.value) }] })
                  }
                >
                  {weekOrder(rule.weekStart).map((d) => (
                    <option key={d} value={d}>
                      {weekdayName(d, locale)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-day`}>{t('dayOfMonth')}</Label>
              <NativeSelect
                id={`${id}-day`}
                value={firstDay}
                data-repeat-month-day=""
                onChange={(event) => set({ monthDays: [Number(event.target.value)] })}
              >
                {DAY_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d === -1 ? t('summary.lastDay') : t('summary.dayN', { monthDay: d })}
                  </option>
                ))}
              </NativeSelect>
              <p className="text-xs text-text-secondary">{t('skipHint')}</p>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function EndField({
  rule,
  set,
  calendar,
}: {
  rule: RecurrenceRule;
  set: (patch: Partial<RecurrenceRule>) => void;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('tasks.repeat');
  const locale = useLocale() as Locale;
  const id = useId();
  const mode = rule.count !== null ? 'count' : rule.until !== null ? 'until' : 'never';
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-end`}>{t('end')}</Label>
        <NativeSelect
          id={`${id}-end`}
          value={mode}
          data-repeat-end=""
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'never') set({ count: null, until: null });
            else if (value === 'count') set({ count: 10, until: null });
            else set({ count: null, until: rule.until ?? '' });
          }}
        >
          <option value="never">{t('ends.never')}</option>
          <option value="count">{t('ends.count')}</option>
          <option value="until">{t('ends.until')}</option>
        </NativeSelect>
      </div>
      {mode === 'count' ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-count`}>{t('countLabel')}</Label>
          <Input
            id={`${id}-count`}
            type="number"
            inputMode="numeric"
            min={1}
            max={1000}
            dir="ltr"
            className="text-start"
            value={rule.count ?? ''}
            data-repeat-count=""
            onChange={(event) => set({ count: Math.max(1, Number(event.target.value) || 1) })}
          />
        </div>
      ) : null}
      {mode === 'until' ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-until`}>{t('untilLabel')}</Label>
          <Input
            id={`${id}-until`}
            type="date"
            dir="ltr"
            className="text-start"
            value={rule.until ?? ''}
            data-repeat-until=""
            onChange={(event) => set({ until: event.target.value })}
          />
          {rule.until ? (
            <p className="text-xs text-text-secondary">{shortDate(rule.until, locale, calendar)}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Reminder definitions (P4-05, ADR-0044): up to five, each "N days before the due date at HH:MM"
 * or "on a date at HH:MM" in the user's time zone. Saved with the task only — delivery is Phase 8,
 * which the hint says plainly.
 */
export function RemindersField({
  reminders,
  hasDue,
  onChange,
  error,
}: {
  reminders: TaskReminder[];
  hasDue: boolean;
  onChange: (reminders: TaskReminder[]) => void;
  error: string | undefined;
}) {
  const t = useTranslations('tasks.reminders');
  const id = useId();
  const replace = (index: number, reminder: TaskReminder) =>
    onChange(reminders.map((r, i) => (i === index ? reminder : r)));
  return (
    <section className="flex flex-col gap-2" data-field="reminders" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-sm font-medium text-text-primary">
        {t('label')}
      </h3>
      <p className="text-sm text-text-secondary">{t('hint')}</p>
      {reminders.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('empty')}</p>
      ) : (
        <ol className="flex flex-col gap-3">
          {reminders.map((reminder, index) => (
            <li
              key={index}
              className="grid items-end gap-2 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_auto]"
              data-reminder={index}
            >
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-${index}-kind`}>{t('kind')}</Label>
                <NativeSelect
                  id={`${id}-${index}-kind`}
                  value={reminder.kind}
                  data-reminder-kind=""
                  onChange={(event) =>
                    replace(
                      index,
                      event.target.value === 'before_due'
                        ? { kind: 'before_due', daysBefore: 0, time: reminder.time }
                        : { kind: 'on_date', date: '', time: reminder.time },
                    )
                  }
                >
                  <option value="before_due">{t('kinds.before_due')}</option>
                  <option value="on_date">{t('kinds.on_date')}</option>
                </NativeSelect>
              </div>
              {reminder.kind === 'before_due' ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${id}-${index}-days`}>{t('daysBefore')}</Label>
                  <Input
                    id={`${id}-${index}-days`}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={30}
                    dir="ltr"
                    className="text-start"
                    value={reminder.daysBefore}
                    onChange={(event) =>
                      replace(index, {
                        ...reminder,
                        daysBefore: Math.min(30, Math.max(0, Number(event.target.value) || 0)),
                      })
                    }
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${id}-${index}-date`}>{t('date')}</Label>
                  <Input
                    id={`${id}-${index}-date`}
                    type="date"
                    dir="ltr"
                    className="text-start"
                    value={reminder.date}
                    onChange={(event) => replace(index, { ...reminder, date: event.target.value })}
                  />
                </div>
              )}
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-${index}-time`}>{t('time')}</Label>
                <Input
                  id={`${id}-${index}-time`}
                  type="time"
                  dir="ltr"
                  className="text-start"
                  value={reminder.time}
                  onChange={(event) =>
                    replace(index, { ...reminder, time: event.target.value.slice(0, 5) })
                  }
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-11 md:size-9"
                aria-label={t('remove', { step: index + 1 })}
                onClick={() => onChange(reminders.filter((_, i) => i !== index))}
              >
                <Trash2Icon aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {reminders.length < TASK_REMINDERS_MAX ? (
        <Button
          type="button"
          variant="outline"
          className="self-start max-md:h-11"
          data-reminder-add=""
          onClick={() =>
            onChange([
              ...reminders,
              hasDue
                ? { kind: 'before_due', daysBefore: 0, time: '09:00' }
                : { kind: 'on_date', date: '', time: '09:00' },
            ])
          }
        >
          <PlusIcon aria-hidden="true" />
          {t('add')}
        </Button>
      ) : (
        <p className="text-xs text-text-secondary">{t('max', { count: TASK_REMINDERS_MAX })}</p>
      )}
    </section>
  );
}

/** Recurring badge on cards and rows: an icon with the rule in words for screen readers. */
export function RecurringBadge({
  rule,
  calendar,
}: {
  rule: RecurrenceRule;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('tasks.repeat');
  const locale = useLocale() as Locale;
  const summary = describeRule(rule, t, locale, calendar);
  return (
    <li className="inline-flex min-w-0 items-center gap-1" data-task-recurring="" title={summary}>
      <RepeatIcon aria-hidden="true" className="size-3.5" />
      <span className="truncate">{t('badge')}</span>
      <span className="sr-only">{`: ${summary}`}</span>
    </li>
  );
}
