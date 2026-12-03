'use client';

import type { AiContextSource, AiSettings, AiUsagePeriod } from '@habit/shared-types';
import { AI_CONTEXT_SOURCES } from '@habit/shared-types';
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
import { EyeIcon, SparklesIcon, Trash2Icon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import {
  useAiContextPreview,
  useAiSettings,
  useAiUsage,
  useDeleteAiHistory,
  useSaveAiSettings,
} from '@/lib/ai/queries';

const CHECKBOX_ROW =
  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md py-2 text-sm text-text-primary';
const CHECKBOX = 'mt-0.5 size-5 shrink-0 accent-accent';
const CARD = 'flex flex-col gap-3 rounded-lg border border-border bg-surface p-4';
/** Sensitive sources the user must opt in to separately (off by default). */
const SENSITIVE: ReadonlySet<AiContextSource> = new Set(['mood', 'journal']);

/**
 * Settings → AI coach (backlog P7-03, ADR-0063): the explicit opt-in with a consent dialog that
 * says what is shared, the per-source data toggles (journal and mood off by default), the usage
 * meter (`GET /ai/usage`), "what the coach sees" (the exact context a message would send) and
 * deleting the coach history. The conversation UI itself is P7-05.
 */
export function AiCoachSettingsPanel() {
  const t = useTranslations('settings.ai');
  const settings = useAiSettings();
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
  const data = settings.data;
  const { enabled, consentedAt, conversationCount } = data;
  return (
    <div className="flex flex-col gap-6" data-ai-settings={enabled ? 'on' : 'off'}>
      <section className="flex flex-col gap-4" aria-labelledby="ai-settings-title">
        <div className="flex flex-col gap-1">
          <h2
            id="ai-settings-title"
            className="flex items-center gap-2 text-lg font-semibold text-text-primary"
          >
            <SparklesIcon aria-hidden="true" className="size-5 text-text-secondary" />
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
          <p className="text-sm text-text-secondary" data-conversation-count={conversationCount}>
            {t('conversationCount', { count: conversationCount })}
          </p>
        </div>
        {data.available ? null : (
          <Alert tone="info" data-ai-unavailable="">
            {t('unavailable')}
          </Alert>
        )}
        <div className="flex flex-wrap gap-3">
          {enabled ? <TurnOffDialog /> : <ConsentDialog />}
          {conversationCount > 0 ? <DeleteHistoryDialog /> : null}
        </div>
      </section>
      <SourcesCard settings={data} />
      <UsageCard />
      <PreviewCard />
    </div>
  );
}

function SourcesCard({ settings }: { settings: AiSettings }) {
  const t = useTranslations('settings.ai.sources');
  const save = useSaveAiSettings();
  const id = useId();
  // The ticked state while a save is in flight, so a checkbox flips the moment it is clicked.
  const [pending, setPending] = useState<Partial<Record<AiContextSource, boolean>>>({});
  const checked = (source: AiContextSource) => pending[source] ?? settings.sources[source];

  async function toggle(source: AiContextSource, value: boolean) {
    setPending((p) => ({ ...p, [source]: value }));
    try {
      await save.mutateAsync({ sources: { [source]: value } });
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    } finally {
      setPending(({ [source]: _done, ...rest }) => rest);
    }
  }

  return (
    <section className={CARD} aria-labelledby={`${id}-title`} data-ai-sources="">
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-base font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <ul className="flex flex-col gap-1">
        {AI_CONTEXT_SOURCES.map((source) => (
          <li key={source}>
            <label htmlFor={`${id}-${source}`} className={CHECKBOX_ROW}>
              <input
                id={`${id}-${source}`}
                type="checkbox"
                className={CHECKBOX}
                checked={checked(source)}
                onChange={(e) => void toggle(source, e.target.checked)}
                aria-describedby={`${id}-${source}-hint`}
                data-ai-source={source}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {t(`items.${source}.label`)}
                  {SENSITIVE.has(source) ? (
                    <span className="ms-2 text-xs font-normal text-text-secondary">
                      {t('sensitive')}
                    </span>
                  ) : null}
                </span>
                <span id={`${id}-${source}-hint`} className="text-text-secondary">
                  {t(`items.${source}.hint`)}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="text-sm text-text-secondary">{t('never')}</p>
    </section>
  );
}

function UsageLine({ label, period }: { label: string; period: AiUsagePeriod }) {
  const t = useTranslations('settings.ai.usage');
  const format = useFormatter();
  return (
    <div className="flex flex-col gap-1" data-ai-usage-period={label}>
      <span className="text-sm text-text-primary">
        {t(label === 'today' ? 'today' : 'month', {
          used: format.number(period.requests.used),
          limit: format.number(period.requests.limit),
        })}
      </span>
      <meter
        className="h-2 w-full"
        min={0}
        max={Math.max(1, period.requests.limit)}
        value={Math.min(period.requests.used, period.requests.limit)}
        aria-label={t(label === 'today' ? 'todayLabel' : 'monthLabel')}
      />
    </div>
  );
}

function UsageCard() {
  const t = useTranslations('settings.ai.usage');
  const usage = useAiUsage();
  const id = useId();
  return (
    <section className={CARD} aria-labelledby={`${id}-title`} data-ai-usage="">
      <h2 id={`${id}-title`} className="text-base font-semibold text-text-primary">
        {t('title')}
      </h2>
      {usage.isError ? (
        <QueryError error={usage.error} onRetry={() => void usage.refetch()} />
      ) : !usage.data ? (
        <Skeleton className="h-12 w-full" />
      ) : (
        <>
          <UsageLine label="today" period={usage.data.today} />
          <UsageLine label="month" period={usage.data.month} />
          <p className="text-sm text-text-secondary">{t('hint')}</p>
        </>
      )}
    </section>
  );
}

function PreviewCard() {
  const t = useTranslations('settings.ai.preview');
  const ts = useTranslations('settings.ai.sources.items');
  const format = useFormatter();
  const display = useDateDisplay();
  const [open, setOpen] = useState(false);
  const preview = useAiContextPreview(open);
  const id = useId();
  const data = preview.data;
  return (
    <section className={CARD} aria-labelledby={`${id}-title`} data-ai-preview={open ? 'open' : ''}>
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="text-base font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <Button
        variant="outline"
        className="min-h-11 self-start"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-ai-preview-toggle=""
      >
        <EyeIcon aria-hidden="true" />
        {open ? t('hide') : t('show')}
      </Button>
      {!open ? null : preview.isError ? (
        <QueryError error={preview.error} onRetry={() => void preview.refetch()} />
      ) : !data ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <div className="flex flex-col gap-3" data-ai-preview-loaded="">
          <p className="text-sm text-text-secondary">
            {t('window', {
              from: format.dateTime(new Date(`${data.window.from}T12:00:00Z`), {
                dateStyle: 'medium',
                timeZone: 'UTC',
                calendar: display.calendar,
              }),
              to: format.dateTime(new Date(`${data.window.to}T12:00:00Z`), {
                dateStyle: 'medium',
                timeZone: 'UTC',
                calendar: display.calendar,
              }),
              tokens: format.number(data.estimatedTokens),
            })}
          </p>
          {data.sections.length === 0 ? (
            <p className="text-sm text-text-primary" data-ai-preview-empty="">
              {t('empty')}
            </p>
          ) : (
            data.sections.map((section) => (
              <div
                key={section.source}
                className="flex flex-col gap-1"
                data-ai-preview-source={section.source}
              >
                <h3 className="text-sm font-semibold text-text-primary">
                  {ts(`${section.source}.label`)}
                </h3>
                {section.lines.length === 0 ? (
                  <p className="text-sm text-text-secondary">{t('noData')}</p>
                ) : (
                  <ul className="flex flex-col gap-0.5 font-mono text-xs text-text-primary">
                    {section.lines.map((line, i) => (
                      <li key={i} dir="auto" className="break-words">
                        {line}
                      </li>
                    ))}
                  </ul>
                )}
                {section.omitted > 0 ? (
                  <p className="text-xs text-text-secondary">
                    {t('omitted', { count: section.omitted })}
                  </p>
                ) : null}
              </div>
            ))
          )}
          {data.truncated ? <p className="text-xs text-text-secondary">{t('truncated')}</p> : null}
          <p className="text-xs text-text-secondary">{t('english')}</p>
        </div>
      )}
    </section>
  );
}

function ConsentDialog() {
  const t = useTranslations('settings.ai');
  const tc = useTranslations('settings.ai.consent');
  const [open, setOpen] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const save = useSaveAiSettings();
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
        <Button className="min-h-11" data-ai-turn-on="">
          {t('turnOn')}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={tc('cancel')} data-ai-consent="">
        <DialogHeader>
          <DialogTitle>{tc('title')}</DialogTitle>
          <DialogDescription>{tc('body')}</DialogDescription>
        </DialogHeader>
        <ul className="flex list-disc flex-col gap-1 ps-5 text-sm text-text-primary">
          <li>{tc('points.sources')}</li>
          <li>{tc('points.sensitive')}</li>
          <li>{tc('points.provider')}</li>
          <li>{tc('points.delete')}</li>
        </ul>
        <Alert tone="info">{tc('notAdvice')}</Alert>
        <label htmlFor={`${id}-agree`} className={CHECKBOX_ROW}>
          <input
            id={`${id}-agree`}
            type="checkbox"
            className={CHECKBOX}
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            data-ai-agree=""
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
            data-ai-consent-confirm=""
          >
            {tc('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TurnOffDialog() {
  const t = useTranslations('settings.ai');
  const to = useTranslations('settings.ai.off');
  const [open, setOpen] = useState(false);
  const [deleteHistory, setDeleteHistory] = useState(false);
  const save = useSaveAiSettings();
  const id = useId();

  async function onConfirm() {
    if (save.isPending) return;
    try {
      await save.mutateAsync({ enabled: false, deleteHistory });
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
        if (!next) setDeleteHistory(false);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-11" data-ai-turn-off="">
          {t('turnOff')}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={to('cancel')} data-ai-off="">
        <DialogHeader>
          <DialogTitle>{to('title')}</DialogTitle>
          <DialogDescription>{to('body')}</DialogDescription>
        </DialogHeader>
        <label htmlFor={`${id}-delete`} className={CHECKBOX_ROW}>
          <input
            id={`${id}-delete`}
            type="checkbox"
            className={CHECKBOX}
            checked={deleteHistory}
            onChange={(e) => setDeleteHistory(e.target.checked)}
            data-ai-delete-history=""
          />
          <span>{to('deleteHistory')}</span>
        </label>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {to('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant={deleteHistory ? 'danger' : 'primary'}
            className="min-h-11"
            aria-disabled={save.isPending}
            onClick={() => void onConfirm()}
            data-ai-off-confirm=""
          >
            {to('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteHistoryDialog() {
  const t = useTranslations('settings.ai.deleteHistory');
  const [open, setOpen] = useState(false);
  const remove = useDeleteAiHistory();

  async function onConfirm() {
    try {
      const { deleted } = await remove.mutateAsync();
      toast({ title: t('done', { count: deleted }), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-11" data-ai-delete-all="">
          <Trash2Icon aria-hidden="true" />
          {t('action')}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t('cancel')} data-ai-delete-all-dialog="">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('body')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {t('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="danger"
            className="min-h-11"
            aria-disabled={remove.isPending}
            onClick={() => {
              if (!remove.isPending) void onConfirm();
            }}
          >
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
