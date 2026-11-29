'use client';

import { localDateAt } from '@habit/habit-engine';
import type { HabitDetail, HabitMetrics, HabitScheduleVersion } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { getIntlLocale } from '@habit/localization';
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Skeleton,
  toast,
} from '@habit/ui';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  FlameIcon,
  PencilIcon,
  SearchXIcon,
  TargetIcon,
  Trash2Icon,
  TrophyIcon,
  CircleCheckBigIcon,
  PercentIcon,
} from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { createElement, useId, useMemo, useState, type ReactNode } from 'react';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import {
  currentVersionOf,
  editorRowOf,
  HEATMAP_DAYS,
  isoWeekdayDate,
  scheduleWordsOf,
  STAT_WINDOWS,
  windowRange,
  type PeriodOptions,
  type StatWindow,
} from '@/lib/habits/detail';
import {
  isNotFound,
  useDetailCheckIn,
  useHabitDetail,
  useHabitMetrics,
  useHabitStatuses,
} from '@/lib/habits/detail-queries';
import { colorClassesOf, formatDuration, longDate } from '@/lib/habits/format';
import { habitIconOf } from '@/lib/habits/icons';
import type { CellChange } from '@/lib/habits/optimistic';
import { useHabitCategories, useHabitLifecycle } from '@/lib/habits/queries';
import type { Locale } from '@/lib/i18n/config';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { HabitDialog, type HabitDialogState } from '../habit-dialog';
import { HabitActivity } from './habit-activity';
import { HabitHeatmap } from './habit-heatmap';
import { HabitNotes } from './habit-notes';
import { TrendChart } from './habit-trends';
import { HistoryCalendar } from './history-calendar';

/**
 * The habit detail page (backlog P3-09, ADR-0037, PRD §3.1 "Habit History and Details"): the
 * habit's description and schedule, current and longest streak, completion %, history calendar,
 * heatmap, trends, private notes, the goal it contributes to (P4-03, ADR-0042) and recent
 * activity. Rendered below `AuthGate`; every value comes from the API (another user's or a
 * deleted habit answers 404 → the not-found state).
 */
export function HabitDetailView({ habitId }: { habitId: string }) {
  const t = useTranslations('habits');
  const locale = useLocale() as Locale;
  const detail = useHabitDetail(habitId);
  const prefs = usePreferences();

  if (detail.isError && isNotFound(detail.error)) return <NotFoundState />;
  if (detail.isError) {
    return <QueryError error={detail.error} onRetry={() => void detail.refetch()} />;
  }
  if (prefs.isError) {
    return <QueryError error={prefs.error} onRetry={() => void prefs.refetch()} />;
  }
  if (detail.isPending || prefs.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <span className="sr-only">{t('detail.loading')}</span>
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }
  const options: PeriodOptions = {
    weekStart: prefs.data.weekStart,
    calendar: prefs.data.calendar,
  };
  return (
    <DetailBody
      detail={detail.data}
      options={options}
      timeZone={prefs.data.timezone}
      locale={locale}
    />
  );
}

function NotFoundState() {
  const t = useTranslations('habits.detail');
  return (
    <div className="flex flex-col gap-4">
      <h1 className="sr-only">{t('notFound.title')}</h1>
      <EmptyState
        icon={<SearchXIcon aria-hidden="true" />}
        title={t('notFound.title')}
        description={t('notFound.description')}
        data-habit-not-found=""
        action={
          <Button asChild>
            <Link href="/habits">{t('notFound.back')}</Link>
          </Button>
        }
      />
    </div>
  );
}

function DetailBody({
  detail,
  options,
  timeZone,
  locale,
}: {
  detail: HabitDetail;
  options: PeriodOptions;
  timeZone: string;
  locale: Locale;
}) {
  const t = useTranslations('habits');
  const errorMessage = useErrorMessage();
  const router = useRouter();
  const { habit } = detail;
  const row = useMemo(() => editorRowOf(detail), [detail]);
  const today = localDateAt(new Date(), timeZone);
  const archived = habit.archivedAt !== null;
  const [windowDays, setWindowDays] = useState<StatWindow>(30);
  const [dialog, setDialog] = useState<HabitDialogState>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingDate, setPendingDate] = useState<string | null>(null);
  const categories = useHabitCategories();
  const lifecycle = useHabitLifecycle();
  const checkIn = useDetailCheckIn(habit.id);

  const stats = windowRange(today, windowDays);
  const year = windowRange(today, HEATMAP_DAYS);
  const metrics = useHabitMetrics(habit.id, stats.from, stats.to);
  const yearMetrics = useHabitMetrics(habit.id, windowRange(today, 365).from, today);
  const heat = useHabitStatuses(habit.id, year.from, year.to);

  const onCheckIn = (change: CellChange) => {
    setPendingDate(change.date);
    checkIn.mutate(
      { ...change, operationId: globalThis.crypto.randomUUID() },
      {
        onError: (error) =>
          toast({
            title: t('toast.checkInFailed'),
            description: errorMessage(error),
            variant: 'error',
          }),
        onSettled: () => setPendingDate(null),
      },
    );
  };

  const runLifecycle = async (action: 'archive' | 'restore' | 'delete') => {
    try {
      await lifecycle.mutateAsync({ id: habit.id, action });
      toast({ title: t(`toast.${action}d`, { habit: habit.name }), variant: 'success' });
      if (action === 'delete') router.push('/habits');
    } catch (error) {
      toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });
    }
  };

  const category = categories.data?.find((c) => c.id === habit.categoryId) ?? null;

  return (
    <div className="flex flex-col gap-6" data-habit-detail={habit.id}>
      <DetailHeader
        detail={detail}
        categoryName={category?.name ?? null}
        locale={locale}
        calendar={options.calendar}
        onEdit={() => setDialog({ mode: 'edit', row })}
        onArchive={() => void runLifecycle(archived ? 'restore' : 'archive')}
        onDelete={() => setConfirmDelete(true)}
      />

      <Section title={t('detail.sections.stats')} id="stats">
        <WindowPicker value={windowDays} onChange={setWindowDays} />
        <StatTiles
          metrics={metrics.data ?? null}
          error={metrics.error}
          unitDays={habit.type !== 'frequency'}
        />
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title={t('detail.sections.calendar')} id="calendar">
          <HistoryCalendar
            row={row}
            today={today}
            options={options}
            locale={locale}
            archived={archived}
            pendingDate={pendingDate}
            onCheckIn={onCheckIn}
          />
        </Section>
        <div className="flex flex-col gap-6">
          <Section title={t('detail.sections.about')} id="about">
            <AboutHabit detail={detail} locale={locale} calendar={options.calendar} />
          </Section>
          <Section title={t('detail.sections.goal')} id="goal">
            <RelatedGoal goal={detail.goal} />
          </Section>
        </div>
      </div>

      <Section title={t('detail.sections.heatmap')} id="heatmap">
        {heat.data ? (
          <HabitHeatmap row={row} data={heat.data} options={options} locale={locale} />
        ) : heat.isError ? (
          <QueryError error={heat.error} onRetry={() => void heat.refetch()} />
        ) : (
          <Skeleton className="h-28 w-full" />
        )}
      </Section>

      <Section title={t('detail.sections.trends')} id="trends">
        {yearMetrics.data ? (
          <div className="grid gap-6 md:grid-cols-2">
            <TrendChart
              kind="weekly"
              buckets={yearMetrics.data.weekly}
              locale={locale}
              calendar={options.calendar}
            />
            <TrendChart
              kind="monthly"
              buckets={yearMetrics.data.monthly}
              locale={locale}
              calendar={options.calendar}
            />
          </div>
        ) : yearMetrics.isError ? (
          <QueryError error={yearMetrics.error} onRetry={() => void yearMetrics.refetch()} />
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title={t('detail.sections.notes')} id="notes">
          <HabitNotes
            habitId={habit.id}
            today={today}
            timeZone={timeZone}
            calendar={options.calendar}
            locale={locale}
            readOnly={archived}
          />
        </Section>
        <Section title={t('detail.sections.activity')} id="activity">
          <HabitActivity
            row={row}
            timeZone={timeZone}
            calendar={options.calendar}
            locale={locale}
          />
        </Section>
      </div>

      <HabitDialog
        state={dialog}
        onClose={() => setDialog(null)}
        today={today}
        calendar={options.calendar}
        categories={categories.data ?? []}
      />

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        {confirmDelete ? (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('delete.title', { habit: habit.name })}</DialogTitle>
              <DialogDescription>{t('delete.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline">{t('delete.cancel')}</Button>
              </DialogClose>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirmDelete(false);
                  void runLifecycle('delete');
                }}
              >
                {t('delete.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

function Section({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      data-section={id}
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-4 md:p-5"
    >
      <h2 id={headingId} className="text-lg font-semibold text-text-primary">
        {title}
      </h2>
      {children}
    </section>
  );
}

function DetailHeader({
  detail,
  categoryName,
  locale,
  calendar,
  onEdit,
  onArchive,
  onDelete,
}: {
  detail: HabitDetail;
  categoryName: string | null;
  locale: Locale;
  calendar: CalendarSystem;
  onEdit: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations('habits');
  const { habit } = detail;
  const color = colorClassesOf(habit.color);
  const archived = habit.archivedAt !== null;
  const version = currentVersionOf(detail);
  return (
    <header className="flex flex-col gap-4">
      <Link
        href="/habits"
        className="inline-flex w-fit items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary max-md:min-h-11"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
        {t('detail.back')}
      </Link>
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className={cn(
              'inline-flex size-12 shrink-0 items-center justify-center rounded-xl border-2',
              color.border,
            )}
          >
            {createElement(habitIconOf(habit.icon), { className: 'size-6 text-text-primary' })}
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-2xl font-semibold break-words text-text-primary md:text-3xl">
              {habit.name}
            </h1>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary">
              <span
                data-habit-state={archived ? 'archived' : 'active'}
                className={cn(
                  'rounded-full border px-2 py-0.5 text-xs font-medium',
                  archived
                    ? 'border-border-strong text-text-secondary'
                    : 'border-accent/60 text-text-primary',
                )}
              >
                {archived ? t('detail.state.archived') : t('detail.state.active')}
              </span>
              <span>{t(`types.${habit.type}`)}</span>
              {version?.target ? (
                <span>· {targetText(version, habit.type, habit.unit, locale, t)}</span>
              ) : null}
              <span>· {categoryName ?? t('detail.noCategory')}</span>
            </p>
            {version ? (
              <p className="text-sm text-text-primary" data-schedule-summary="">
                <ScheduleText version={version} locale={locale} />
                {/* No-break space: when the line wraps, the separator stays with the schedule. */}
                {'\u00a0· '}
                <span className="text-text-secondary">
                  {t('detail.since', { day: longDate(habit.startsOn, locale, calendar) })}
                </span>
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('detail.actions.label')}>
          {archived ? null : (
            <Button variant="outline" className="max-md:h-11" onClick={onEdit} data-detail-edit="">
              <PencilIcon aria-hidden="true" />
              {t('row.edit')}
            </Button>
          )}
          <Button variant="outline" className="max-md:h-11" onClick={onArchive}>
            {archived ? (
              <ArchiveRestoreIcon aria-hidden="true" />
            ) : (
              <ArchiveIcon aria-hidden="true" />
            )}
            {archived ? t('archived.restore') : t('row.archive')}
          </Button>
          <Button variant="ghost" className="text-danger max-md:h-11" onClick={onDelete}>
            <Trash2Icon aria-hidden="true" />
            {t('row.delete')}
          </Button>
        </div>
      </div>
    </header>
  );
}

type Translate = ReturnType<typeof useTranslations<'habits'>>;

function targetText(
  version: HabitScheduleVersion,
  type: HabitDetail['habit']['type'],
  unit: string | null,
  locale: Locale,
  t: Translate,
): string {
  const target = version.target!;
  const value =
    type === 'duration'
      ? formatDuration(target.value, locale)
      : new Intl.NumberFormat(getIntlLocale(locale), { maximumFractionDigits: 3 }).format(
          target.value,
        );
  const shownUnit = unit ?? (type === 'negative' ? t('units.lapses') : '');
  return t(target.comparison === 'at_most' ? 'editor.targetAtMost' : 'editor.targetAtLeast', {
    target: value,
    unit: shownUnit,
  }).trim();
}

const WEEK_START_ISO = { monday: 1, saturday: 6, sunday: 7 } as const;

function ScheduleText({ version, locale }: { version: HabitScheduleVersion; locale: Locale }) {
  const t = useTranslations('habits.detail.schedule');
  const format = useFormatter();
  const words = scheduleWordsOf(version);
  const list = (items: string[]) =>
    new Intl.ListFormat(getIntlLocale(locale), { style: 'long', type: 'conjunction' }).format(
      items,
    );
  switch (words.key) {
    case 'daily':
      return <>{t('daily')}</>;
    case 'weekdays': {
      // In the order of the version's week (Saturday first for a Saturday week).
      const first = WEEK_START_ISO[version.weekStart];
      const ordered = [...words.days].sort((a, b) => ((a - first + 7) % 7) - ((b - first + 7) % 7));
      const names = ordered.map((d) =>
        new Intl.DateTimeFormat(getIntlLocale(locale), { weekday: 'long', timeZone: 'UTC' }).format(
          new Date(`${isoWeekdayDate(d)}T12:00:00Z`),
        ),
      );
      return <>{t('weekdays', { days: list(names) })}</>;
    }
    case 'interval':
      return <>{t('interval', { count: words.count })}</>;
    case 'timesPerPeriod':
      return <>{t('timesPerPeriod', { count: words.count, period: words.period })}</>;
    case 'monthlyDays':
      return (
        <>
          {t('monthlyDays', {
            days: list(words.days.map((d) => (d === -1 ? t('lastDay') : format.number(d)))),
          })}
        </>
      );
  }
}

function AboutHabit({
  detail,
  locale,
  calendar,
}: {
  detail: HabitDetail;
  locale: Locale;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('habits.detail');
  const { habit } = detail;
  const version = currentVersionOf(detail);
  const format = useFormatter();
  return (
    <dl className="grid gap-3 text-sm">
      <div className="flex flex-col gap-0.5">
        <dt className="text-text-secondary">{t('about.description')}</dt>
        <dd
          dir="auto"
          className="break-words whitespace-pre-wrap text-text-primary"
          data-habit-description=""
        >
          {habit.description ?? (
            <span className="text-text-secondary">{t('about.noDescription')}</span>
          )}
        </dd>
      </div>
      {version ? (
        <div className="flex flex-col gap-0.5">
          <dt className="text-text-secondary">{t('about.schedule')}</dt>
          <dd className="text-text-primary">
            <ScheduleText version={version} locale={locale} />
            {version.graceDays > 0 ? ` · ${t('about.grace', { count: version.graceDays })}` : ''}
          </dd>
        </div>
      ) : null}
      <div className="flex flex-col gap-0.5">
        <dt className="text-text-secondary">{t('about.dates')}</dt>
        <dd className="text-text-primary">
          {habit.endsOn
            ? t('about.range', {
                from: longDate(habit.startsOn, locale, calendar),
                to: longDate(habit.endsOn, locale, calendar),
              })
            : t('about.from', { from: longDate(habit.startsOn, locale, calendar) })}
        </dd>
      </div>
      {detail.scheduleVersions.length > 1 ? (
        <div className="flex flex-col gap-0.5">
          <dt className="text-text-secondary">{t('about.versions')}</dt>
          <dd className="text-text-primary">{format.number(detail.scheduleVersions.length)}</dd>
        </div>
      ) : null}
    </dl>
  );
}

function WindowPicker({
  value,
  onChange,
}: {
  value: StatWindow;
  onChange: (w: StatWindow) => void;
}) {
  const t = useTranslations('habits.detail.stats');
  return (
    <div
      className="flex flex-wrap gap-2"
      role="group"
      aria-label={t('window')}
      data-window-picker=""
    >
      {STAT_WINDOWS.map((w) => (
        <Button
          key={w}
          size="sm"
          variant={w === value ? 'primary' : 'outline'}
          aria-pressed={w === value}
          className="max-md:h-11"
          onClick={() => onChange(w)}
        >
          {t(`windows.${w}`)}
        </Button>
      ))}
    </div>
  );
}

function StatTiles({
  metrics,
  error,
  unitDays,
}: {
  metrics: HabitMetrics | null;
  error: unknown;
  unitDays: boolean;
}) {
  const t = useTranslations('habits');
  const format = useFormatter();
  if (!metrics) {
    if (error) return <QueryError error={error} />;
    return <Skeleton className="h-24 w-full" />;
  }
  const streak = (n: number) =>
    unitDays ? t('stats.streakDays', { count: n }) : t('stats.streakPeriods', { count: n });
  const { completion } = metrics;
  const tiles = [
    {
      key: 'current',
      icon: FlameIcon,
      label: t('detail.stats.current'),
      value: streak(metrics.currentStreak.length),
    },
    {
      key: 'longest',
      icon: TrophyIcon,
      label: t('detail.stats.longest'),
      value: streak(metrics.longestStreak.length),
    },
    {
      key: 'rate',
      icon: PercentIcon,
      label: t('detail.stats.rate'),
      value:
        completion.rate === null
          ? t('detail.stats.noRate')
          : format.number(completion.rate, 'percent'),
      hint: t('detail.stats.rateHint', {
        completed: format.number(completion.completed),
        judged: format.number(completion.completed + completion.missed),
      }),
    },
    {
      key: 'total',
      icon: CircleCheckBigIcon,
      label: t('detail.stats.total'),
      value: format.number(completion.completed),
    },
  ];
  return (
    <ul className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-live="polite">
      {tiles.map((tile) => (
        <li
          key={tile.key}
          data-stat={tile.key}
          className="flex flex-col gap-1 rounded-lg border border-border bg-background p-3"
        >
          <span className="flex items-center gap-1.5 text-xs text-text-secondary">
            <tile.icon aria-hidden="true" className="size-3.5" />
            {tile.label}
          </span>
          <span className="text-xl font-semibold text-text-primary tabular-nums">{tile.value}</span>
          {tile.hint ? <span className="text-xs text-text-secondary">{tile.hint}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** The goal this habit contributes to (P4-03, ADR-0042); chosen in the habit dialog. */
function RelatedGoal({ goal }: { goal: HabitDetail['goal'] }) {
  const t = useTranslations('habits.detail.goal');
  if (!goal) {
    return (
      <div className="flex items-start gap-3 text-sm text-text-secondary" data-related-goal="none">
        <TargetIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <p>{t('empty')}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 text-sm" data-related-goal={goal.id}>
      <div className="flex items-start gap-3">
        <TargetIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-text-secondary" />
        <div className="flex min-w-0 flex-col gap-1">
          {goal.state === 'deleted' ? (
            <span className="font-medium break-words text-text-primary" dir="auto">
              {goal.title}
            </span>
          ) : (
            <Link
              href={`/goals/${goal.id}`}
              className="inline-flex min-h-11 items-center rounded-md font-medium break-words text-text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50"
              dir="auto"
              data-related-goal-link=""
            >
              {goal.title}
            </Link>
          )}
          {goal.state === 'active' ? null : (
            <span className="text-xs text-text-secondary">{t(`states.${goal.state}`)}</span>
          )}
        </div>
      </div>
    </div>
  );
}
