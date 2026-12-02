'use client';

import { getIntlCalendar, type CalendarSystem } from '@habit/localization';
import {
  RECOMMENDATION_FEEDBACK_REASONS,
  RECOMMENDATION_LIMITS,
  type Recommendation,
  type RecommendationFeedbackReason,
  type RecommendationStatus,
} from '@habit/shared-types';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Skeleton,
  cn,
  toast,
} from '@habit/ui';
import { ArchiveIcon, ChartLineIcon, CheckCircleIcon } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { QueryError } from '@/components/status/query-error';
import { ApiError } from '@/lib/api/errors';
import { useExperiments } from '@/lib/experiments/experiments';
import { Link } from '@/lib/i18n/navigation';
import {
  RECOMMENDATION_TABS,
  tabCount,
  useRecommendationSync,
  useRecommendations,
  useTransitionRecommendation,
} from '@/lib/recommendations/recommendations';
import { ExperimentsPanel, StartExperimentDialog } from './experiments-view';
import { InsightCard } from './insights-view';

/**
 * The insights page body on `/{locale}/insights` with the recommendation lifecycle (backlog
 * P6-04, ADR-0058): the page asks the server to turn current insights into recommendations, then
 * lists them in three tabs — Active (presented), Accepted (accepted / experimenting / evaluated)
 * and Archived (set aside / archived). Each active card offers Accept, "Not for me" (a reason,
 * an optional note) and Dismiss; an accepted one "Start experiment", which opens the experiment
 * dialog (P6-05, ADR-0059) and then the fourth tab, Experiments. Every move is the server's state
 * machine; a refused or stale move refreshes the list. Focus moves to the tab panel when a card
 * leaves it.
 */
type MoveKind = 'accepted' | 'rejected' | 'archived';
const VIEW_TABS = [...RECOMMENDATION_TABS, 'experiments'] as const;
type ViewTab = (typeof VIEW_TABS)[number];

export function RecommendationsView() {
  const t = useTranslations('insights');
  const tl = useTranslations('insights.lifecycle');
  const locale = useLocale();
  const dir = locale === 'fa' ? 'rtl' : 'ltr';
  const id = useId();
  const [tab, setTab] = useState<ViewTab>('active');
  const sync = useRecommendationSync();
  // The experiments tab keeps the Active list loaded for the tab counts.
  const list = useRecommendations(
    tab === 'experiments' ? 'active' : tab,
    sync.isSuccess || sync.isError,
  );
  const experiments = useExperiments();
  const [starting, setStarting] = useState<Recommendation | null>(null);
  const startTrigger = useRef<HTMLButtonElement | null>(null);
  const started = useRef(false);
  const move = useTransitionRecommendation();
  const panelRef = useRef<HTMLDivElement>(null);
  const [rejecting, setRejecting] = useState<Recommendation | null>(null);
  const rejectTrigger = useRef<HTMLButtonElement | null>(null);
  const submitted = useRef(false);

  async function run(
    recommendation: Recommendation,
    to: MoveKind,
    feedback?: { reason: RecommendationFeedbackReason; note: string | null },
  ): Promise<boolean> {
    try {
      await move.mutateAsync({ recommendation, to, ...(feedback ? { feedback } : {}) });
      toast({ variant: 'success', title: tl(`toasts.${to}`) });
      panelRef.current?.focus();
      return true;
    } catch (error) {
      const conflict =
        error instanceof ApiError &&
        (error.code === 'VERSION_CONFLICT' || error.code === 'CONFLICT');
      toast({ variant: 'error', title: conflict ? tl('toasts.conflict') : tl('toasts.failed') });
      return false;
    }
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, current: ViewTab) {
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const index = VIEW_TABS.indexOf(current);
    let next: number | null = null;
    if (event.key === forward) next = (index + 1) % VIEW_TABS.length;
    else if (event.key === back) next = (index - 1 + VIEW_TABS.length) % VIEW_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = VIEW_TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const target = VIEW_TABS[next]!;
    setTab(target);
    document.getElementById(`${id}-tab-${target}`)?.focus();
  }

  const counts = list.data?.counts;
  const total = counts ? Object.values(counts).reduce((n, c) => n + c, 0) : 0;

  const experimentCount = experiments.data
    ? Object.values(experiments.data.counts).reduce((n, c) => n + c, 0)
    : undefined;
  const countOf = (name: ViewTab): number | undefined =>
    name === 'experiments' ? experimentCount : counts ? tabCount(counts, name) : undefined;

  let body;
  if (tab === 'experiments') {
    body = <ExperimentsPanel />;
  } else if (list.isError) {
    body = <QueryError error={list.error} onRetry={() => void list.refetch()} />;
  } else if (!list.data) {
    body = (
      <div aria-busy="true" className="flex flex-col gap-4" data-insights-loading="">
        <p className="sr-only" role="status">
          {sync.isPending ? tl('syncing') : t('loading')}
        </p>
        {[0, 1].map((n) => (
          <Skeleton key={n} className="h-44 w-full rounded-lg" />
        ))}
      </div>
    );
  } else if (list.data.data.length === 0) {
    body =
      tab === 'active' && total === 0 ? (
        <EmptyState
          data-insights-empty=""
          icon={<ChartLineIcon />}
          title={t('emptyTitle')}
          description={t('emptyBody')}
          action={
            <Button asChild variant="outline" className="min-h-11">
              <Link href="/habits">{t('emptyAction')}</Link>
            </Button>
          }
        />
      ) : (
        <EmptyState
          data-recommendations-empty={tab}
          icon={tab === 'archived' ? <ArchiveIcon /> : <CheckCircleIcon />}
          title={tl(`empty.${tab}Title`)}
          description={tl(`empty.${tab}Body`, { days: RECOMMENDATION_LIMITS.cooldownDays })}
        />
      );
  } else {
    const { data, calendar } = list.data;
    body = (
      <div className="flex flex-col gap-4" data-insights="">
        {tab === 'active' && (
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-text-primary">
              {t('count', { count: data.length })}
            </p>
            <p className="text-sm text-text-secondary">{t('note')}</p>
          </div>
        )}
        <ul className="grid gap-4 lg:grid-cols-2">
          {data.map((rec) => (
            <li
              key={rec.id}
              className="min-w-0"
              data-recommendation-id={rec.id}
              data-recommendation-status={rec.status}
            >
              <InsightCard
                insight={rec.insight}
                calendar={calendar}
                status={<LifecycleStatus recommendation={rec} calendar={calendar} />}
                actions={
                  <Actions
                    recommendation={rec}
                    busy={move.isPending}
                    onMove={(to) => void run(rec, to)}
                    onStart={(trigger) => {
                      startTrigger.current = trigger;
                      started.current = false;
                      setStarting(rec);
                    }}
                    onReject={(trigger) => {
                      rejectTrigger.current = trigger;
                      submitted.current = false;
                      setRejecting(rec);
                    }}
                  />
                }
              />
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-recommendations="">
      <div
        role="tablist"
        aria-label={tl('tabs.label')}
        className="grid grid-cols-2 gap-1 rounded-lg border border-border p-1 sm:inline-grid sm:grid-cols-4 sm:self-start"
      >
        {VIEW_TABS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`${id}-tab-${name}`}
            aria-selected={tab === name}
            aria-controls={`${id}-panel`}
            tabIndex={tab === name ? 0 : -1}
            className={cn(
              'flex min-h-11 items-center justify-center gap-2 rounded-md px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50',
              tab === name
                ? 'bg-accent/15 font-semibold text-text-primary'
                : 'text-text-secondary hover:bg-surface-secondary',
            )}
            onClick={() => setTab(name)}
            onKeyDown={(event) => onTabKey(event, name)}
            data-recommendations-tab={name}
          >
            <span>{name === 'experiments' ? t('experiments.tab') : tl(`tabs.${name}`)}</span>
            {countOf(name) !== undefined && (
              <span
                className="rounded-full bg-surface-secondary px-2 text-xs tabular-nums"
                data-recommendations-count={name}
              >
                {tl('tabCount', { count: countOf(name)! })}
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        ref={panelRef}
        id={`${id}-panel`}
        role="tabpanel"
        tabIndex={-1}
        aria-labelledby={`${id}-tab-${tab}`}
        className="rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50"
        data-recommendations-panel={tab}
      >
        {body}
      </div>
      <FeedbackDialog
        open={rejecting !== null}
        pending={move.isPending}
        onOpenChange={(open) => {
          if (!open) setRejecting(null);
        }}
        onSubmit={async (feedback) => {
          if (!rejecting) return;
          if (await run(rejecting, 'rejected', feedback)) {
            submitted.current = true;
            setRejecting(null);
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = rejectTrigger.current;
          if (!submitted.current && trigger?.isConnected) trigger.focus();
          else panelRef.current?.focus();
        }}
      />
      <StartExperimentDialog
        recommendation={starting}
        onOpenChange={(open) => {
          if (!open) setStarting(null);
        }}
        onStarted={() => {
          started.current = true;
          setStarting(null);
          setTab('experiments');
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = startTrigger.current;
          if (!started.current && trigger?.isConnected) trigger.focus();
          else panelRef.current?.focus();
        }}
      />
    </div>
  );
}

const STAMP: Record<
  Exclude<RecommendationStatus, 'detected' | 'presented'>,
  keyof Recommendation['timestamps']
> = {
  accepted: 'acceptedAt',
  rejected: 'rejectedAt',
  experimenting: 'experimentStartedAt',
  evaluated: 'evaluatedAt',
  archived: 'archivedAt',
};

function LifecycleStatus({
  recommendation: rec,
  calendar,
}: {
  recommendation: Recommendation;
  calendar: CalendarSystem;
}) {
  const tl = useTranslations('insights.lifecycle');
  const te = useTranslations('insights.experiments');
  const format = useFormatter();
  if (rec.status === 'detected' || rec.status === 'presented') return null;
  const at = rec.timestamps[STAMP[rec.status]];
  const when = at
    ? format.dateTime(new Date(at), {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        calendar: getIntlCalendar(calendar),
      })
    : '—';
  return (
    <div
      className="flex flex-col gap-1 rounded-md bg-surface-secondary px-3 py-2 text-sm text-text-secondary"
      data-recommendation-lifecycle=""
    >
      <p className="font-medium text-text-primary">{tl(`status.${rec.status}`, { when })}</p>
      {rec.feedback && (
        <p data-recommendation-reason={rec.feedback.reason}>
          {tl('reasonLine', { reason: tl(`reasons.${rec.feedback.reason}`) })}
        </p>
      )}
      {rec.feedback?.note && (
        <p className="break-words">{tl('noteLine', { note: rec.feedback.note })}</p>
      )}
      {rec.status === 'experimenting' && (
        <p data-recommendation-experiment-note="">{tl('experimentNote')}</p>
      )}
      {rec.status === 'evaluated' && rec.outcome && (
        <p data-recommendation-outcome={rec.outcome}>{te(`outcome.${rec.outcome}`)}</p>
      )}
    </div>
  );
}

function Actions({
  recommendation: rec,
  busy,
  onMove,
  onReject,
  onStart,
}: {
  recommendation: Recommendation;
  busy: boolean;
  onMove: (to: MoveKind) => void;
  onReject: (trigger: HTMLButtonElement) => void;
  onStart: (trigger: HTMLButtonElement) => void;
}) {
  const tl = useTranslations('insights.lifecycle.actions');
  const button = (
    kind: string,
    label: string,
    variant: 'primary' | 'outline' | 'ghost',
    onClick: (el: HTMLButtonElement) => void,
  ) => (
    <Button
      key={kind}
      type="button"
      variant={variant}
      className="min-h-11"
      disabled={busy}
      onClick={(event) => onClick(event.currentTarget)}
      data-recommendation-action={kind}
    >
      {label}
    </Button>
  );
  switch (rec.status) {
    case 'presented':
      return (
        <>
          {button('accept', tl('accept'), 'primary', () => onMove('accepted'))}
          {button('reject', tl('reject'), 'outline', onReject)}
          {button('dismiss', tl('dismiss'), 'ghost', () => onMove('archived'))}
        </>
      );
    case 'accepted':
      return (
        <>
          {button('experiment', tl('startExperiment'), 'outline', onStart)}
          {button('archive', tl('archive'), 'ghost', () => onMove('archived'))}
        </>
      );
    case 'experimenting':
    case 'evaluated':
      return button('archive', tl('archive'), 'ghost', () => onMove('archived'));
    default:
      return null;
  }
}

function FeedbackDialog({
  open,
  pending,
  onOpenChange,
  onSubmit,
  onCloseAutoFocus,
}: {
  open: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (feedback: { reason: RecommendationFeedbackReason; note: string | null }) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('insights.lifecycle.feedback');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('close')}
        onCloseAutoFocus={onCloseAutoFocus}
        data-recommendation-feedback=""
      >
        {open && <FeedbackForm pending={pending} onSubmit={onSubmit} />}
      </DialogContent>
    </Dialog>
  );
}

function FeedbackForm({
  pending,
  onSubmit,
}: {
  pending: boolean;
  onSubmit: (feedback: { reason: RecommendationFeedbackReason; note: string | null }) => void;
}) {
  const t = useTranslations('insights.lifecycle.feedback');
  const tr = useTranslations('insights.lifecycle.reasons');
  const id = useId();
  const [reason, setReason] = useState<RecommendationFeedbackReason | null>(null);
  const [note, setNote] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reason === null) return;
    const trimmed = note.trim();
    onSubmit({ reason, note: trimmed === '' ? null : trimmed });
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogDescription>{t('description')}</DialogDescription>
      </DialogHeader>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-sm font-medium text-text-primary">{t('legend')}</legend>
        {RECOMMENDATION_FEEDBACK_REASONS.map((value) => (
          <label
            key={value}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-surface-secondary"
          >
            <input
              type="radio"
              name={`${id}-reason`}
              className="size-5 accent-accent"
              checked={reason === value}
              onChange={() => setReason(value)}
              data-feedback-reason={value}
            />
            <span>{tr(value)}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-note`} className="text-sm font-medium text-text-primary">
          {t('noteLabel')}
        </label>
        <textarea
          id={`${id}-note`}
          value={note}
          maxLength={RECOMMENDATION_LIMITS.noteMaxLength}
          onChange={(event) => setNote(event.target.value)}
          aria-describedby={`${id}-note-hint`}
          className="min-h-20 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50"
          data-feedback-note=""
        />
        <p id={`${id}-note-hint`} className="text-xs text-text-secondary">
          {t('noteHint', { max: RECOMMENDATION_LIMITS.noteMaxLength })}
        </p>
      </div>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" className="min-h-11">
            {t('cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          className="min-h-11"
          disabled={reason === null || pending}
          data-feedback-submit=""
        >
          {t('submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}
