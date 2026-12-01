'use client';

import { nextBreakKind, type FocusTimerView } from '@habit/habit-engine';
import type { FocusKind, FocusSession, FocusState } from '@habit/shared-types';
import { Alert, Button, Label, NativeSelect, Skeleton, cn, toast } from '@habit/ui';
import { MaximizeIcon, MinimizeIcon, SettingsIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { createElement, useCallback, useEffect, useId, useRef, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useErrorMessage } from '@/lib/api/error-messages';
import { useFocusCommand, useFocusState, type FocusSnapshot } from '@/lib/focus/queries';
import { DEFAULT_GOAL_FILTERS, useGoals } from '@/lib/goals/queries';
import { DEFAULT_TASK_FILTERS, useTasks } from '@/lib/tasks/queries';
import { Link } from '@/lib/i18n/navigation';
import { FocusAnalyticsView } from './focus-analytics';
import { FocusHistory } from './focus-history';
import { FocusSettingsDialog } from './focus-settings-dialog';
import { formatClock, useFocusClock } from './use-focus-clock';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Plays a short tone at a phase change when the user allows sound (no file, no dependency). */
function chime() {
  try {
    const Ctx = window.AudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 660;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.6);
    osc.onended = () => void ctx.close();
  } catch {
    // Audio is a nicety; a browser that refuses it changes nothing.
  }
}

/** The two views of `/focus`: the timer (default) and the analytics (`?view=analytics`). */
export const FOCUS_VIEWS = ['timer', 'analytics'] as const;
export type FocusViewName = (typeof FOCUS_VIEWS)[number];
export const parseFocusView = (value: string | null): FocusViewName =>
  value === 'analytics' ? 'analytics' : 'timer';

/**
 * The focus screen: the timer (backlog P5-01, ADR-0049) or the analytics (P5-02, ADR-0050),
 * switched with `?view=analytics` so each is a link of its own.
 */
export function FocusView() {
  const t = useTranslations('focus.views');
  const view = parseFocusView(useSearchParams().get('view'));
  return (
    <div className="flex flex-col gap-6">
      <nav aria-label={t('label')} data-focus-views="">
        <ul className="inline-flex gap-1 rounded-lg border border-border p-1">
          {FOCUS_VIEWS.map((v) => (
            <li key={v}>
              <Link
                href={v === 'timer' ? '/focus' : '/focus?view=analytics'}
                aria-current={view === v ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-4 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50',
                  view === v
                    ? 'bg-accent/15 font-semibold text-text-primary'
                    : 'text-text-secondary hover:text-text-primary',
                )}
                data-focus-view={v}
              >
                {t(v)}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {view === 'analytics' ? <FocusAnalyticsView /> : <FocusTimerScreen />}
    </div>
  );
}

/**
 * The timer screen (backlog P5-01, ADR-0049): a Pomodoro timer drawn from server timestamps,
 * start / pause / resume / finish / skip break / abandon, task and goal links, a distraction-free
 * full-screen view, today's focus against the daily target, and the history. Everything recorded
 * comes from the server; reloading or backgrounding the tab loses nothing.
 */
function FocusTimerScreen() {
  const t = useTranslations('focus');
  const query = useFocusState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  if (query.isError) {
    return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  }
  if (!query.data) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-8" data-focus="">
      <FocusTimer
        snapshot={query.data}
        onSettings={() => setSettingsOpen(true)}
        onRefresh={() => void query.refetch()}
      />
      <FocusHistory />
      <FocusSettingsDialog
        open={settingsOpen}
        settings={query.data.state.settings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}

function phaseKey(session: FocusSession | null, view: FocusTimerView | null) {
  if (!session || !view) return 'idle';
  if (view.phase === 'paused') return 'paused';
  return session.kind;
}

function FocusTimer({
  snapshot,
  onSettings,
  onRefresh,
}: {
  snapshot: FocusSnapshot;
  onSettings: () => void;
  onRefresh: () => void;
}) {
  const t = useTranslations('focus');
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  const params = useSearchParams();
  const command = useFocusCommand();
  const { state, offsetMs } = snapshot;
  const active = state.active;
  const [distractionFree, setDistractionFree] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const initialTask = params.get('taskId');
  const initialGoal = params.get('goalId');
  const [taskId, setTaskId] = useState(initialTask && UUID.test(initialTask) ? initialTask : '');
  const [goalId, setGoalId] = useState(initialGoal && UUID.test(initialGoal) ? initialGoal : '');
  const id = useId();

  const onEnded = useCallback(() => {
    if (state.settings.soundEnabled) chime();
    // The server settles the segment at its natural end (and starts the break if automatic);
    // a short delay absorbs the last fraction of a second of clock difference.
    window.setTimeout(onRefresh, 750);
  }, [onRefresh, state.settings.soundEnabled]);
  const view = useFocusClock(active, offsetMs, onEnded);
  const phase = phaseKey(active, view);

  // Announce phase changes once (never every second).
  const lastPhase = useRef<string | null>(null);
  useEffect(() => {
    const key = `${active?.id ?? 'none'}:${phase}`;
    if (lastPhase.current === null) {
      lastPhase.current = key;
      return;
    }
    if (lastPhase.current !== key) {
      lastPhase.current = key;
      setAnnouncement(t(`announce.${phase}`));
    }
  }, [active?.id, phase, t]);

  // The tab title shows the time left while a segment runs.
  const baseTitle = useRef<string | null>(null);
  useEffect(() => {
    if (baseTitle.current === null) baseTitle.current = document.title;
    if (active && view) {
      document.title = `${formatClock(view.remainingMs, locale)} · ${t(`phase.${phase}`)}`;
    } else {
      document.title = baseTitle.current;
    }
  }, [active, view, locale, phase, t]);
  useEffect(
    () => () => {
      if (baseTitle.current !== null) document.title = baseTitle.current;
    },
    [],
  );

  // Escape leaves the distraction-free view.
  useEffect(() => {
    if (!distractionFree) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDistractionFree(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [distractionFree]);
  const exitRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (distractionFree) exitRef.current?.focus();
  }, [distractionFree]);

  const run = (input: Parameters<typeof command.mutate>[0]) =>
    command.mutate(input, {
      onError: (error) =>
        toast({ variant: 'error', title: t('toast.failed'), description: errorMessage(error) }),
    });

  const lastWasFocus =
    !active && state.lastEnded?.kind === 'focus' && state.lastEnded.status === 'completed';
  const breakKind: FocusKind = nextBreakKind(
    Math.max(1, state.cycle.completedInCycle),
    state.settings.longBreakEvery,
  );
  const remaining = view ? view.remainingMs : state.settings.focusMinutes * 60_000;
  const planned = view ? view.plannedMs : state.settings.focusMinutes * 60_000;
  const progress = planned > 0 ? Math.min(1, 1 - remaining / planned) : 0;
  const pending = command.isPending;

  const clock = (
    <div className="flex flex-col items-center gap-3" data-focus-timer="" data-focus-phase={phase}>
      <p
        className="text-sm font-medium uppercase tracking-wide text-text-secondary"
        data-focus-phase-label=""
      >
        {t(`phase.${phase}`)}
      </p>
      <p
        className={cn(
          'font-semibold tabular-nums text-text-primary',
          distractionFree ? 'text-7xl md:text-9xl' : 'text-6xl md:text-8xl',
        )}
        data-focus-remaining=""
        aria-label={t('remaining', { clock: formatClock(remaining, locale) })}
      >
        <bdi dir="ltr">{formatClock(remaining, locale)}</bdi>
      </p>
      <div
        className="h-2 w-full max-w-sm overflow-hidden rounded-full bg-surface-secondary"
        role="progressbar"
        aria-label={t('progressLabel')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
      >
        <div className="h-full bg-accent" style={{ width: `${Math.round(progress * 100)}%` }} />
      </div>
      {active && (active.task || active.goal) && (
        <p className="text-center text-sm text-text-secondary" data-focus-link="">
          {active.task && t('linkedTask', { title: active.task.title })}
          {active.task && active.goal && ' · '}
          {active.goal && t('linkedGoal', { title: active.goal.title })}
        </p>
      )}
    </div>
  );

  const controls = (
    <div className="flex flex-wrap items-center justify-center gap-2" data-focus-controls="">
      {!active && (
        <>
          <Button
            type="button"
            size="lg"
            className="min-h-11"
            disabled={pending}
            data-focus-start=""
            onClick={() =>
              run({
                type: 'start',
                body: { kind: 'focus', taskId: taskId || null, goalId: goalId || null },
              })
            }
          >
            {t('actions.start')}
          </Button>
          {lastWasFocus && (
            <Button
              type="button"
              size="lg"
              variant="secondary"
              className="min-h-11"
              disabled={pending}
              data-focus-start-break={breakKind}
              onClick={() => run({ type: 'start', body: { kind: breakKind } })}
            >
              {t(`actions.${breakKind}`)}
            </Button>
          )}
        </>
      )}
      {active && view && view.phase !== 'paused' && (
        <Button
          type="button"
          size="lg"
          variant="secondary"
          className="min-h-11"
          disabled={pending}
          data-focus-pause=""
          onClick={() => run({ type: 'pause', id: active.id })}
        >
          {t('actions.pause')}
        </Button>
      )}
      {active && view?.phase === 'paused' && (
        <Button
          type="button"
          size="lg"
          className="min-h-11"
          disabled={pending}
          data-focus-resume=""
          onClick={() => run({ type: 'resume', id: active.id })}
        >
          {t('actions.resume')}
        </Button>
      )}
      {active && (
        <Button
          type="button"
          size="lg"
          variant={active.kind === 'focus' ? 'primary' : 'outline'}
          className="min-h-11"
          disabled={pending}
          data-focus-complete=""
          onClick={() => run({ type: 'complete', id: active.id })}
        >
          {active.kind === 'focus' ? t('actions.finish') : t('actions.skipBreak')}
        </Button>
      )}
      {active && view && view.phase !== 'ended' && active.plannedMinutes + 5 <= 240 && (
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={pending}
          data-focus-extend=""
          onClick={() => run({ type: 'extend', id: active.id, minutes: 5 })}
        >
          {t('actions.extend', { minutes: 5 })}
        </Button>
      )}
      {active?.kind === 'focus' && (
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          disabled={pending}
          data-focus-abandon=""
          onClick={() => run({ type: 'abandon', id: active.id })}
        >
          {t('actions.abandon')}
        </Button>
      )}
    </div>
  );

  const live = (
    <p className="sr-only" aria-live="polite" data-focus-announcer="">
      {announcement}
    </p>
  );

  if (distractionFree) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('distractionFree.label')}
        className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-8 bg-background p-6"
        data-focus-distraction-free=""
      >
        {clock}
        {controls}
        <Button
          ref={exitRef}
          type="button"
          variant="ghost"
          className="min-h-11"
          data-focus-exit-distraction-free=""
          onClick={() => setDistractionFree(false)}
        >
          {createElement(MinimizeIcon, { 'aria-hidden': true })}
          {t('distractionFree.exit')}
        </Button>
        {live}
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-6" aria-labelledby={`${id}-timer`}>
      <h2 id={`${id}-timer`} className="sr-only">
        {t('timerHeading')}
      </h2>
      <TodayProgress state={state} />
      <div className="flex flex-col gap-6 rounded-xl border border-border bg-surface p-4 md:p-8">
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-focus-enter-distraction-free=""
            onClick={() => setDistractionFree(true)}
          >
            {createElement(MaximizeIcon, { 'aria-hidden': true })}
            {t('distractionFree.enter')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label={t('settings.open')}
            data-focus-settings=""
            onClick={onSettings}
          >
            {createElement(SettingsIcon, { 'aria-hidden': true })}
          </Button>
        </div>
        {clock}
        {!active && (
          <LinkPicker taskId={taskId} goalId={goalId} onTask={setTaskId} onGoal={setGoalId} />
        )}
        {controls}
        {lastWasFocus && !state.settings.autoStartBreaks && (
          <p className="text-center text-sm text-text-secondary">{t('breakHint')}</p>
        )}
      </div>
      {live}
    </section>
  );
}

function TodayProgress({ state }: { state: FocusState }) {
  const t = useTranslations('focus');
  const minutes = Math.floor(state.today.focusSeconds / 60);
  const percent = state.today.targetPercent;
  return (
    <div className="flex flex-col gap-2" data-focus-today="">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium text-text-primary" data-focus-today-minutes={minutes}>
          {state.today.targetMinutes > 0
            ? t('today.ofTarget', { minutes, target: state.today.targetMinutes })
            : t('today.noTarget', { minutes })}
        </p>
        <p
          className="text-sm text-text-secondary"
          data-focus-today-sessions={state.today.completedSessions}
        >
          {t('today.sessions', { count: state.today.completedSessions })}
        </p>
      </div>
      {percent !== null && (
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-surface-secondary"
          role="progressbar"
          aria-label={t('today.label')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}

function LinkPicker({
  taskId,
  goalId,
  onTask,
  onGoal,
}: {
  taskId: string;
  goalId: string;
  onTask: (id: string) => void;
  onGoal: (id: string) => void;
}) {
  const t = useTranslations('focus');
  const id = useId();
  const tasks = useTasks(DEFAULT_TASK_FILTERS);
  const goals = useGoals(DEFAULT_GOAL_FILTERS);
  const openTasks = (tasks.data?.data ?? []).filter(
    (task) => task.status === 'todo' || task.status === 'in_progress' || task.id === taskId,
  );
  const goalList = goals.data?.data ?? [];
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-focus-links="">
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-task`}>{t('link.task')}</Label>
        <NativeSelect
          id={`${id}-task`}
          className="min-h-11"
          value={taskId}
          onChange={(e) => onTask(e.target.value)}
          data-focus-task-select=""
        >
          <option value="">{t('link.none')}</option>
          {openTasks.map((task) => (
            <option key={task.id} value={task.id}>
              {task.title}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-goal`}>{t('link.goal')}</Label>
        <NativeSelect
          id={`${id}-goal`}
          className="min-h-11"
          value={goalId}
          onChange={(e) => onGoal(e.target.value)}
          data-focus-goal-select=""
        >
          <option value="">{t('link.none')}</option>
          {goalList.map((goal) => (
            <option key={goal.id} value={goal.id}>
              {goal.title}
            </option>
          ))}
        </NativeSelect>
      </div>
      {(tasks.isError || goals.isError) && (
        <Alert tone="danger" className="sm:col-span-2">
          {t('link.failed')}
        </Alert>
      )}
    </div>
  );
}
