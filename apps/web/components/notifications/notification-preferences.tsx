'use client';

import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationPreferences,
} from '@habit/shared-types';
import { NOTIFICATION_REMINDER_LIMITS } from '@habit/shared-validation';
import { Alert, Button, NativeSelect, Skeleton, toast } from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { PushSettings } from './push-settings';
import {
  useNotificationPreferences,
  useSaveNotificationPreferences,
} from '@/lib/notifications/queries';

const CHECKBOX = 'size-5 shrink-0 accent-accent disabled:opacity-50';

/**
 * Settings → Notifications (backlog P8-04, ADR-0070): a category × channel matrix of checkboxes
 * (each saves at once), Web Push on this device and its device list (P8-05, ADR-0071), and quiet
 * hours in the profile time zone. A channel the server reports unavailable is shown disabled with
 * "Not available" (push: no VAPID keys; email: not configured). Email (P8-06, ADR-0072) also needs a
 * verified address: until then its column is disabled with a note. Reminder defaults (P8-07,
 * ADR-0073): the time of goal-deadline reminders and the opt-in inactivity nudge.
 */
export function NotificationPreferencesPanel() {
  const t = useTranslations('settings.notifications');
  const prefs = useNotificationPreferences();

  if (prefs.isError) {
    return <QueryError error={prefs.error} onRetry={() => void prefs.refetch()} />;
  }
  if (!prefs.data) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-8" data-notification-preferences="">
      <Matrix prefs={prefs.data} />
      <PushSettings />
      <QuietHours key={JSON.stringify(prefs.data.quietHours)} prefs={prefs.data} />
      <ReminderSettings key={JSON.stringify(prefs.data.reminders)} prefs={prefs.data} />
    </div>
  );
}

function Matrix({ prefs }: { prefs: NotificationPreferences }) {
  const t = useTranslations('settings.notifications');
  const tCat = useTranslations('notifications.categories');
  const save = useSaveNotificationPreferences();
  const available = new Map(prefs.channels.map((c) => [c.channel, c.available]));
  // Email goes to verified addresses only (P8-06): configured but unverified → disabled + note.
  const needsVerification = available.get('email') === true && !prefs.emailVerified;
  const usable = (channel: NotificationChannel) =>
    available.get(channel) === true && !(channel === 'email' && needsVerification);
  // The box shows its new state at once; the saved preferences take over when the save ends.
  const [pending, setPending] = useState<Record<string, boolean>>({});

  async function onToggle(
    category: NotificationCategory,
    channel: NotificationChannel,
    on: boolean,
  ) {
    const key = `${category}.${channel}`;
    setPending((p) => ({ ...p, [key]: on }));
    try {
      await save.mutateAsync({
        categories: { [category]: { ...prefs.categories[category], [channel]: on } },
      });
      toast({ title: t('saved'), variant: 'success' });
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    } finally {
      setPending((p) => {
        const next = { ...p };
        delete next[key];
        return next;
      });
    }
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="notification-matrix-title">
      <div className="flex flex-col gap-1">
        <h2 id="notification-matrix-title" className="text-lg font-semibold text-text-primary">
          {t('matrixTitle')}
        </h2>
        <p className="text-sm text-text-secondary">{t('matrixDescription')}</p>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full border-collapse text-sm" data-notification-matrix="">
          <thead>
            <tr className="border-b border-border bg-surface-secondary">
              <th scope="col" className="p-3 text-start font-medium text-text-primary">
                {t('category')}
              </th>
              {NOTIFICATION_CHANNELS.map((channel) => (
                <th
                  key={channel}
                  scope="col"
                  className="p-2 text-center font-medium text-text-primary"
                  data-channel={channel}
                >
                  <span className="flex flex-col items-center gap-0.5">
                    {t(`channels.${channel}`)}
                    {usable(channel) ? null : (
                      <span className="text-xs font-normal text-text-secondary">
                        {available.get(channel) ? t('verifyFirst') : t('notAvailable')}
                      </span>
                    )}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {NOTIFICATION_CATEGORIES.map((category) => (
              <tr key={category} className="border-b border-border last:border-b-0">
                <th scope="row" className="p-3 text-start font-normal text-text-primary">
                  {tCat(category)}
                </th>
                {NOTIFICATION_CHANNELS.map((channel) => {
                  const on =
                    pending[`${category}.${channel}`] ?? prefs.categories[category][channel];
                  const disabled = !usable(channel) || save.isPending;
                  return (
                    <td key={channel} className="p-0 text-center">
                      <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center has-[:disabled]:cursor-not-allowed">
                        <input
                          type="checkbox"
                          className={CHECKBOX}
                          checked={on}
                          disabled={disabled}
                          aria-label={t('toggle', {
                            channel: t(`channels.${channel}`),
                            category: tCat(category),
                          })}
                          onChange={(e) => void onToggle(category, channel, e.target.checked)}
                          data-pref={`${category}.${channel}`}
                        />
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {needsVerification ? (
        <p className="text-sm text-text-secondary" data-email-unverified="">
          {t('emailUnverified')}
        </p>
      ) : null}
    </section>
  );
}

function QuietHours({ prefs }: { prefs: NotificationPreferences }) {
  const t = useTranslations('settings.notifications');
  const id = useId();
  const save = useSaveNotificationPreferences();
  const [enabled, setEnabled] = useState(prefs.quietHours.enabled);
  const [start, setStart] = useState(prefs.quietHours.start);
  const [end, setEnd] = useState(prefs.quietHours.end);
  const invalid = start === end;

  async function onSave() {
    if (invalid || save.isPending) return;
    try {
      await save.mutateAsync({ quietHours: { enabled, start, end } });
      toast({ title: t('saved'), variant: 'success' });
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby={`${id}-title`}
      data-quiet-hours={prefs.quietHours.enabled ? 'on' : 'off'}
    >
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-lg font-semibold text-text-primary">
          {t('quietTitle')}
        </h2>
        <p className="text-sm text-text-secondary">
          {t('quietDescription', { timeZone: `\u2068${prefs.timeZone}\u2069` })}
        </p>
      </div>
      <label
        htmlFor={`${id}-on`}
        className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-text-primary"
      >
        <input
          id={`${id}-on`}
          type="checkbox"
          className={CHECKBOX}
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          data-quiet-enabled=""
        />
        {t('quietEnabled')}
      </label>
      <div className="flex flex-wrap gap-4">
        <label className="flex flex-col gap-1 text-sm text-text-primary" htmlFor={`${id}-start`}>
          {t('quietStart')}
          <input
            id={`${id}-start`}
            type="time"
            dir="ltr"
            required
            value={start}
            disabled={!enabled}
            onChange={(e) => setStart(e.target.value)}
            className="min-h-11 rounded-md border border-border bg-background px-3 text-text-primary disabled:opacity-50"
            data-quiet-start=""
          />
        </label>
        <label className="flex flex-col gap-1 text-sm text-text-primary" htmlFor={`${id}-end`}>
          {t('quietEnd')}
          <input
            id={`${id}-end`}
            type="time"
            dir="ltr"
            required
            value={end}
            disabled={!enabled}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${id}-error` : undefined}
            onChange={(e) => setEnd(e.target.value)}
            className="min-h-11 rounded-md border border-border bg-background px-3 text-text-primary disabled:opacity-50"
            data-quiet-end=""
          />
        </label>
      </div>
      {invalid ? (
        <Alert tone="danger" id={`${id}-error`}>
          {t('sameTime')}
        </Alert>
      ) : null}
      <Button
        type="button"
        className="min-h-11 self-start"
        disabled={invalid || save.isPending}
        onClick={() => void onSave()}
        data-quiet-save=""
      >
        {t('saveQuiet')}
      </Button>
    </section>
  );
}

const INACTIVITY_DAY_OPTIONS = Array.from(
  {
    length:
      NOTIFICATION_REMINDER_LIMITS.inactivityDaysMax -
      NOTIFICATION_REMINDER_LIMITS.inactivityDaysMin +
      1,
  },
  (_, i) => NOTIFICATION_REMINDER_LIMITS.inactivityDaysMin + i,
);

function ReminderSettings({ prefs }: { prefs: NotificationPreferences }) {
  const t = useTranslations('settings.notifications.reminders');
  const tn = useTranslations('settings.notifications');
  const format = useFormatter();
  const id = useId();
  const save = useSaveNotificationPreferences();
  const [time, setTime] = useState(prefs.reminders.time);
  const [inactivity, setInactivity] = useState(prefs.reminders.inactivity);
  const [days, setDays] = useState(prefs.reminders.inactivityDays);
  const invalid = !/^([01]\d|2[0-3]):[0-5]\d$/.test(time);

  async function onSave() {
    if (invalid || save.isPending) return;
    try {
      await save.mutateAsync({ reminders: { time, inactivity, inactivityDays: days } });
      toast({ title: tn('saved'), variant: 'success' });
    } catch {
      toast({ title: tn('failed'), variant: 'error' });
    }
  }

  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby={`${id}-title`}
      data-reminder-settings={prefs.reminders.inactivity ? 'on' : 'off'}
    >
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-lg font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">
          {t('description', { timeZone: `\u2068${prefs.timeZone}\u2069` })}
        </p>
      </div>
      <label className="flex flex-col gap-1 text-sm text-text-primary" htmlFor={`${id}-time`}>
        {t('time')}
        <input
          id={`${id}-time`}
          type="time"
          dir="ltr"
          required
          value={time}
          aria-invalid={invalid || undefined}
          onChange={(e) => setTime(e.target.value.slice(0, 5))}
          className="min-h-11 self-start rounded-md border border-border bg-background px-3 text-text-primary"
          data-reminder-default-time=""
        />
      </label>
      <label
        htmlFor={`${id}-inactivity`}
        className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-text-primary"
      >
        <input
          id={`${id}-inactivity`}
          type="checkbox"
          className={CHECKBOX}
          checked={inactivity}
          aria-describedby={`${id}-inactivity-hint`}
          onChange={(e) => setInactivity(e.target.checked)}
          data-inactivity-enabled=""
        />
        {t('inactivity')}
      </label>
      <p id={`${id}-inactivity-hint`} className="text-sm text-text-secondary">
        {t('inactivityHint')}
      </p>
      <label className="flex flex-col gap-1 text-sm text-text-primary" htmlFor={`${id}-days`}>
        {t('inactivityDays')}
        <div className="w-32">
          <NativeSelect
            id={`${id}-days`}
            value={String(days)}
            disabled={!inactivity}
            onChange={(e) => setDays(Number(e.target.value))}
            className="min-h-11"
            data-inactivity-days=""
          >
            {INACTIVITY_DAY_OPTIONS.map((n) => (
              <option key={n} value={String(n)}>
                {format.number(n)}
              </option>
            ))}
          </NativeSelect>
        </div>
      </label>
      <Button
        type="button"
        className="min-h-11 self-start"
        disabled={invalid || save.isPending}
        onClick={() => void onSave()}
        data-reminder-save=""
      >
        {t('save')}
      </Button>
    </section>
  );
}
