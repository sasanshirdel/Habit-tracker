'use client';

import type { WeekStart } from '@habit/localization';
import type { PlannerAvailability, PlannerAvailabilityDay } from '@habit/shared-types';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { getIntlLocale } from '@habit/localization';
import type { Locale } from '@/lib/i18n/config';
import { fromTimeInput, toTimeInput, weekdayOrder } from '@/lib/planner/grid';

/** A weekday's name in the user's language (2024-01-01 was a Monday). */
function weekdayName(weekday: number, locale: Locale): string {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2024, 0, weekday)));
}

/**
 * The user's available hours per weekday (backlog P4-07, ADR-0045): one window per day or "not
 * available", in the user's week order. Saving replaces all seven days.
 */
export function AvailabilityDialog({
  open,
  availability,
  weekStart,
  pending,
  error,
  onSave,
  onClose,
}: {
  open: boolean;
  availability: PlannerAvailability | undefined;
  weekStart: WeekStart;
  pending: boolean;
  error: string | null;
  onSave: (days: PlannerAvailabilityDay[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner');
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent closeLabel={t('dialog.close')} data-planner-availability-dialog="">
        {open && availability && (
          <AvailabilityForm
            availability={availability}
            weekStart={weekStart}
            pending={pending}
            error={error}
            onSave={onSave}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function AvailabilityForm({
  availability,
  weekStart,
  pending,
  error,
  onSave,
  onClose,
}: {
  availability: PlannerAvailability;
  weekStart: WeekStart;
  pending: boolean;
  error: string | null;
  onSave: (days: PlannerAvailabilityDay[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner');
  const locale = useLocale() as Locale;
  const id = useId();
  const [days, setDays] = useState(() =>
    availability.days.map((d) => ({
      weekday: d.weekday,
      on: d.startMinute !== null,
      start: d.startMinute ?? 540,
      end: d.endMinute ?? 1020,
    })),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const update = (weekday: number, change: Partial<(typeof days)[number]>) =>
    setDays((all) => all.map((d) => (d.weekday === weekday ? { ...d, ...change } : d)));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (days.some((d) => d.on && d.end <= d.start)) {
      setProblem(t('availability.invalid'));
      return;
    }
    setProblem(null);
    onSave(
      days.map((d) =>
        d.on
          ? { weekday: d.weekday, startMinute: d.start, endMinute: d.end }
          : { weekday: d.weekday, startMinute: null, endMinute: null },
      ),
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{t('availability.title')}</DialogTitle>
        <DialogDescription>{t('availability.description')}</DialogDescription>
      </DialogHeader>
      {availability.isDefault && (
        <p className="text-sm text-text-secondary">{t('availability.isDefault')}</p>
      )}
      {(problem ?? error) && (
        <Alert tone="danger" role="alert">
          {problem ?? error}
        </Alert>
      )}
      <ul className="flex flex-col gap-3">
        {weekdayOrder(weekStart).map((weekday) => {
          const day = days.find((d) => d.weekday === weekday)!;
          const name = weekdayName(weekday, locale);
          return (
            <li
              key={weekday}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-end gap-2"
              data-planner-weekday={weekday}
            >
              <label className="flex min-h-11 items-center gap-2 text-sm text-text-primary">
                <input
                  type="checkbox"
                  className="size-5 accent-accent"
                  checked={day.on}
                  onChange={(e) => update(weekday, { on: e.target.checked })}
                  aria-label={t('availability.available', { weekday: name })}
                />
                <span aria-hidden="true">{name}</span>
              </label>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-${weekday}-start`} className="text-xs">
                  {t('availability.start')}
                </Label>
                <Input
                  id={`${id}-${weekday}-start`}
                  type="time"
                  step={900}
                  className="min-h-11"
                  disabled={!day.on}
                  value={toTimeInput(day.start)}
                  onChange={(e) => {
                    const m = fromTimeInput(e.target.value);
                    if (m !== null) update(weekday, { start: m });
                  }}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-${weekday}-end`} className="text-xs">
                  {t('availability.end')}
                </Label>
                <Input
                  id={`${id}-${weekday}-end`}
                  type="time"
                  step={900}
                  className="min-h-11"
                  disabled={!day.on}
                  value={toTimeInput(day.end)}
                  onChange={(e) => {
                    const m = fromTimeInput(e.target.value);
                    if (m !== null) update(weekday, { end: m === 0 ? 1440 : m });
                  }}
                />
              </div>
            </li>
          );
        })}
      </ul>
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {t('dialog.cancel')}
        </Button>
        <Button type="submit" className="min-h-11" disabled={pending}>
          {t('availability.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
