'use client';

import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Skeleton,
  toast,
} from '@habit/ui';
import { HeartPulseIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { Link } from '@/lib/i18n/navigation';
import { useSaveWellbeingSettings, useWellbeingSettings } from '@/lib/wellbeing/queries';
import { DeleteAllDialog } from './delete-all-dialog';

const CHECKBOX_ROW =
  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md py-2 text-sm text-text-primary';
const CHECKBOX = 'mt-0.5 size-5 shrink-0 accent-accent';

/**
 * Settings → Wellbeing (backlog P5-05, ADR-0053): the explicit opt-in. Off by default; turning it
 * on needs the consent checkbox in a dialog that says what is stored (and that it is not a medical
 * tool); turning it off can also delete every check-in. Deleting all check-ins works on or off.
 */
export function WellbeingSettingsPanel() {
  const t = useTranslations('settings.wellbeing');
  const settings = useWellbeingSettings();
  const format = useFormatter();
  const display = useDateDisplay();

  if (settings.isError) {
    return <QueryError error={settings.error} onRetry={() => void settings.refetch()} />;
  }
  if (!settings.data) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  const { enabled, consentedAt, recordCount } = settings.data;
  return (
    <section
      className="flex flex-col gap-4"
      aria-labelledby="wellbeing-settings-title"
      data-wellbeing-settings={enabled ? 'on' : 'off'}
    >
      <div className="flex flex-col gap-1">
        <h2
          id="wellbeing-settings-title"
          className="flex items-center gap-2 text-lg font-semibold text-text-primary"
        >
          <HeartPulseIcon aria-hidden="true" className="size-5 text-text-secondary" />
          {enabled ? t('statusOn') : t('statusOff')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
        {enabled && consentedAt ? (
          <p className="text-sm text-text-secondary" data-consented-at={consentedAt}>
            {t('consentedAt', {
              when: format.dateTime(new Date(consentedAt), {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: display.timeZone,
                calendar: display.calendar,
              }),
            })}
          </p>
        ) : null}
        <p className="text-sm text-text-secondary" data-record-count={recordCount}>
          {t('recordCount', { count: recordCount })}
        </p>
      </div>
      <div className="flex flex-wrap gap-3">
        {enabled ? (
          <>
            <Button asChild variant="primary" className="min-h-11">
              <Link href="/wellbeing">{t('open')}</Link>
            </Button>
            <TurnOffDialog />
          </>
        ) : (
          <ConsentDialog />
        )}
        {recordCount > 0 ? <DeleteAllDialog label={t('deleteAll')} /> : null}
      </div>
    </section>
  );
}

function ConsentDialog() {
  const t = useTranslations('settings.wellbeing');
  const tc = useTranslations('settings.wellbeing.consent');
  const [open, setOpen] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const save = useSaveWellbeingSettings();
  const id = useId();

  async function onConfirm() {
    if (!agreed || save.isPending) return;
    try {
      await save.mutateAsync({ enabled: true, consent: true });
      toast({ title: t('saved'), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setAgreed(false);
      }}
    >
      <DialogTrigger asChild>
        <Button className="min-h-11" data-wellbeing-turn-on="">
          {t('turnOn')}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={tc('cancel')} data-wellbeing-consent="">
        <DialogHeader>
          <DialogTitle>{tc('title')}</DialogTitle>
          <DialogDescription>{tc('body')}</DialogDescription>
        </DialogHeader>
        <ul className="flex list-disc flex-col gap-1 ps-5 text-sm text-text-primary">
          <li>{tc('points.private')}</li>
          <li>{tc('points.export')}</li>
          <li>{tc('points.delete')}</li>
        </ul>
        <Alert tone="info">{tc('notMedical')}</Alert>
        <label htmlFor={`${id}-agree`} className={CHECKBOX_ROW}>
          <input
            id={`${id}-agree`}
            type="checkbox"
            className={CHECKBOX}
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            data-wellbeing-agree=""
          />
          <span>{tc('agree')}</span>
        </label>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {tc('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            className="min-h-11"
            disabled={!agreed}
            aria-disabled={save.isPending || !agreed}
            onClick={() => void onConfirm()}
            data-wellbeing-consent-confirm=""
          >
            {tc('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TurnOffDialog() {
  const t = useTranslations('settings.wellbeing');
  const to = useTranslations('settings.wellbeing.off');
  const [open, setOpen] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const save = useSaveWellbeingSettings();
  const id = useId();

  async function onConfirm() {
    if (save.isPending) return;
    try {
      await save.mutateAsync({ enabled: false, deleteData });
      toast({ title: t('saved'), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDeleteData(false);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-11" data-wellbeing-turn-off="">
          {t('turnOff')}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={to('cancel')} data-wellbeing-off="">
        <DialogHeader>
          <DialogTitle>{to('title')}</DialogTitle>
          <DialogDescription>{to('body')}</DialogDescription>
        </DialogHeader>
        <label htmlFor={`${id}-delete`} className={CHECKBOX_ROW}>
          <input
            id={`${id}-delete`}
            type="checkbox"
            className={CHECKBOX}
            checked={deleteData}
            onChange={(e) => setDeleteData(e.target.checked)}
            aria-describedby={`${id}-hint`}
            data-wellbeing-delete-data=""
          />
          <span>{to('deleteData')}</span>
        </label>
        <p id={`${id}-hint`} className="text-sm text-text-secondary">
          {to('deleteHint')}
        </p>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {to('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant={deleteData ? 'danger' : 'primary'}
            className="min-h-11"
            aria-disabled={save.isPending}
            onClick={() => void onConfirm()}
            data-wellbeing-off-confirm=""
          >
            {to('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
