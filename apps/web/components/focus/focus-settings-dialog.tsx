'use client';

import { FOCUS_SETTINGS_LIMITS, type FocusSettings } from '@habit/shared-types';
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
  toast,
} from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { useSaveFocusSettings } from '@/lib/focus/queries';

const NUMBER_FIELDS = [
  'focusMinutes',
  'shortBreakMinutes',
  'longBreakMinutes',
  'longBreakEvery',
  'dailyTargetMinutes',
] as const;
type NumberField = (typeof NUMBER_FIELDS)[number];

/** Pomodoro settings: durations, long-break rhythm, daily target, automatic breaks, sound. */
export function FocusSettingsDialog({
  open,
  settings,
  onClose,
}: {
  open: boolean;
  settings: FocusSettings;
  onClose: () => void;
}) {
  const t = useTranslations('focus.settings');
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent closeLabel={t('close')} data-focus-settings-dialog="">
        {open && <SettingsForm settings={settings} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function SettingsForm({ settings, onClose }: { settings: FocusSettings; onClose: () => void }) {
  const t = useTranslations('focus.settings');
  const tFocus = useTranslations('focus');
  const errorMessage = useErrorMessage();
  const save = useSaveFocusSettings();
  const id = useId();
  const [values, setValues] = useState<Record<NumberField, string>>(
    () =>
      Object.fromEntries(NUMBER_FIELDS.map((f) => [f, String(settings[f])])) as Record<
        NumberField,
        string
      >,
  );
  const [autoStartBreaks, setAutoStartBreaks] = useState(settings.autoStartBreaks);
  const [soundEnabled, setSoundEnabled] = useState(settings.soundEnabled);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = {} as Record<NumberField, number>;
    for (const field of NUMBER_FIELDS) {
      const value = Number(values[field]);
      const { min, max } = FOCUS_SETTINGS_LIMITS[field];
      if (!Number.isInteger(value) || value < min || value > max) {
        setProblem(t('invalid', { field: t(`fields.${field}`), min, max }));
        return;
      }
      parsed[field] = value;
    }
    setProblem(null);
    save.mutate(
      { ...parsed, autoStartBreaks, soundEnabled, expectedVersion: settings.version },
      {
        onSuccess: () => {
          toast({ variant: 'success', title: t('saved') });
          onClose();
        },
        onError: (error) => setProblem(errorMessage(error)),
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogDescription>{t('description')}</DialogDescription>
      </DialogHeader>
      {problem && (
        <Alert tone="danger" role="alert">
          {problem}
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {NUMBER_FIELDS.map((field) => (
          <div key={field} className="flex flex-col gap-1">
            <Label htmlFor={`${id}-${field}`}>{t(`fields.${field}`)}</Label>
            <Input
              id={`${id}-${field}`}
              type="number"
              inputMode="numeric"
              min={FOCUS_SETTINGS_LIMITS[field].min}
              max={FOCUS_SETTINGS_LIMITS[field].max}
              className="min-h-11"
              value={values[field]}
              data-focus-setting={field}
              onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))}
            />
          </div>
        ))}
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm text-text-primary">
        <input
          type="checkbox"
          className="size-5 accent-accent"
          checked={autoStartBreaks}
          data-focus-setting="autoStartBreaks"
          onChange={(e) => setAutoStartBreaks(e.target.checked)}
        />
        {t('fields.autoStartBreaks')}
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm text-text-primary">
        <input
          type="checkbox"
          className="size-5 accent-accent"
          checked={soundEnabled}
          data-focus-setting="soundEnabled"
          onChange={(e) => setSoundEnabled(e.target.checked)}
        />
        {t('fields.soundEnabled')}
      </label>
      <DialogFooter>
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {tFocus('actions.cancel')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={save.isPending}
          data-focus-settings-save=""
        >
          {t('save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
