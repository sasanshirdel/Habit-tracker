'use client';

import { addDays } from '@habit/habit-engine';
import type { HabitWeekRow } from '@habit/shared-types';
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
  NativeSelect,
  Skeleton,
  toast,
} from '@habit/ui';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  LayoutGridIcon,
  ListChecksIcon,
  PlusIcon,
} from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useCallback, useId, useState } from 'react';
import { OfflineSnapshotNote } from '@/components/offline/snapshot-note';
import { QueryError } from '@/components/status/query-error';
import { useErrorMessage } from '@/lib/api/error-messages';
import { weekRangeLabel } from '@/lib/habits/format';
import {
  useArchivedHabits,
  useCheckIn,
  useHabitCategories,
  useHabitLifecycle,
  useHabitWeek,
  weekQueryKey,
} from '@/lib/habits/queries';
import { onboardingDismissed } from '@/lib/habits/templates';
import type { Locale } from '@/lib/i18n/config';
import { habitWeekSnapshot, withPendingCheckIns } from '@/lib/offline/snapshot';
import { useOfflineSnapshot } from '@/lib/offline/use-snapshot';
import { HabitDialog, type HabitDialogState } from './habit-dialog';
import { HabitMatrix } from './habit-matrix';
import type { RowAction } from './habit-row';
import { HabitsMobile } from './habits-mobile';
import { Onboarding } from './onboarding';
import { TemplateLibrary } from './template-library';
import { useWideLayout } from './use-wide-layout';

const ALL = '';
const UNCATEGORISED = 'none';

/**
 * The habits screen (backlog P3-07, ADR-0035): week navigation, category filter, the week summary,
 * the weekly matrix, the create/edit dialog, archive/delete from each row's menu and the archived
 * habits with Restore. Below `md` the matrix gives way to the phone layout — week strip and habit
 * cards (P3-08, ADR-0036) — over the same data, check-ins and dialogs. Rendered only below
 * `AuthGate`; every value comes from the API.
 */
export function HabitsView() {
  const t = useTranslations('habits');
  const format = useFormatter();
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const titleId = useId();
  const [start, setStart] = useState<string | null>(null);
  const [category, setCategory] = useState<string>(ALL);
  const [dialog, setDialog] = useState<HabitDialogState>(null);
  const [toDelete, setToDelete] = useState<HabitWeekRow | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  // P3-10: offered while the user has no habits, until skipped or finished (ADR-0038).
  const [onboarding, setOnboarding] = useState(() => !onboardingDismissed());
  const categoryId = category === ALL ? null : category;
  const queryKey = weekQueryKey(start, categoryId);
  const week = useHabitWeek(start, categoryId);
  const categories = useHabitCategories();
  const archived = useArchivedHabits(showArchived);
  const { mutateAsync: changeLifecycle } = useHabitLifecycle();
  const { checkIn } = useCheckIn(queryKey);
  const wide = useWideLayout();
  // P8-02 (ADR-0068): this week's snapshot stands in while the API cannot be reached.
  const offline = useOfflineSnapshot('habits.week', week, {
    enabled: start === null && categoryId === null,
    toSnapshot: habitWeekSnapshot,
    withPending: withPendingCheckIns,
  });

  const runLifecycle = useCallback(
    async (
      row: { habit: { id: string; name: string } },
      action: 'archive' | 'restore' | 'delete',
    ) => {
      try {
        await changeLifecycle({ id: row.habit.id, action });
        toast({ title: t(`toast.${action}d`, { habit: row.habit.name }), variant: 'success' });
      } catch (error) {
        toast({
          title: t('toast.actionFailed'),
          description: errorMessage(error),
          variant: 'error',
        });
      }
    },
    [changeLifecycle, t, errorMessage],
  );

  const onAction = useCallback(
    (action: RowAction, row: HabitWeekRow) => {
      if (action === 'edit') setDialog({ mode: 'edit', row });
      else if (action === 'archive') void runLifecycle(row, 'archive');
      else setToDelete(row);
    },
    [runLifecycle],
  );

  if ((week.isPending && !offline) || wide === null) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (week.isError && !offline) {
    return <QueryError error={week.error} onRetry={() => void week.refetch()} />;
  }

  const data = offline?.data ?? week.data;
  if (!data) return null;
  const calendar = data.calendar;
  const isCurrentWeek = data.from <= data.today && data.today <= data.to;
  const rangeLabel = weekRangeLabel(data.from, data.to, locale, calendar);
  const filtered = categoryId !== null;
  const summary = data.summary;
  const PrevIcon = locale === 'fa' ? ChevronRightIcon : ChevronLeftIcon;
  const NextIcon = locale === 'fa' ? ChevronLeftIcon : ChevronRightIcon;
  const canGoNext = data.to < data.today;

  const browseTemplates = (
    <Button
      variant="outline"
      size={wide ? 'default' : 'lg'}
      onClick={() => setLibraryOpen(true)}
      data-browse-templates=""
    >
      <LayoutGridIcon aria-hidden="true" />
      {t('templates.browse')}
    </Button>
  );
  const filter = (
    <>
      <label className="sr-only" htmlFor="habit-category-filter">
        {t('filter.label')}
      </label>
      <div className={wide ? 'w-48' : 'w-full'}>
        <NativeSelect
          id="habit-category-filter"
          className={wide ? 'w-48' : 'h-11 w-full'}
          value={category}
          onChange={(event) => setCategory(event.target.value)}
          data-category-filter=""
        >
          <option value={ALL}>{t('filter.all')}</option>
          <option value={UNCATEGORISED}>{t('filter.uncategorised')}</option>
          {(categories.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      {wide ? null : <div className="w-full [&>button]:w-full">{browseTemplates}</div>}
    </>
  );
  const empty =
    data.habits.length === 0 ? (
      !filtered && onboarding ? (
        <Onboarding onFinish={() => setOnboarding(false)} />
      ) : (
        <EmptyState
          icon={<ListChecksIcon />}
          title={filtered ? t('empty.filteredTitle') : t('empty.title')}
          description={filtered ? t('empty.filteredDescription') : t('empty.description')}
          action={
            filtered ? undefined : (
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  size={wide ? 'default' : 'lg'}
                  onClick={() => setDialog({ mode: 'create' })}
                  data-create-first=""
                >
                  <PlusIcon aria-hidden="true" />
                  {t('empty.action')}
                </Button>
                {browseTemplates}
              </div>
            )
          }
        />
      )
    ) : null;

  return (
    <div className="flex flex-col gap-5" data-habits-view={wide ? 'matrix' : 'cards'}>
      {offline ? <OfflineSnapshotNote savedAt={offline.savedAt} /> : null}
      {wide ? null : (
        <HabitsMobile
          week={data}
          calendar={calendar}
          titleId={titleId}
          rangeLabel={rangeLabel}
          isCurrentWeek={isCurrentWeek}
          canGoNext={canGoNext}
          filter={filter}
          empty={empty}
          onStep={(step) => setStart(addDays(data.from, step === 'next' ? 7 : -7))}
          onThisWeek={() => setStart(null)}
          onCreate={() => setDialog({ mode: 'create' })}
          onCheckIn={checkIn}
          onAction={onAction}
        />
      )}
      {wide ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              className="flex flex-wrap items-center gap-2"
              role="group"
              aria-label={t('week.navigation')}
            >
              <Button
                variant="outline"
                size="icon"
                aria-label={t('week.previous')}
                data-week-nav="previous"
                onClick={() => setStart(addDays(data.from, -7))}
              >
                <PrevIcon aria-hidden="true" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-week-nav="today"
                disabled={isCurrentWeek}
                onClick={() => setStart(null)}
              >
                {t('week.thisWeek')}
              </Button>
              <Button
                variant="outline"
                size="icon"
                aria-label={t('week.next')}
                data-week-nav="next"
                disabled={!canGoNext}
                onClick={() => setStart(addDays(data.from, 7))}
              >
                <NextIcon aria-hidden="true" />
              </Button>
              <h2
                id={titleId}
                className="ms-1 text-lg font-semibold text-text-primary"
                aria-live="polite"
                data-week-range={data.from}
              >
                {rangeLabel}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {filter}
              {browseTemplates}
              <Button onClick={() => setDialog({ mode: 'create' })} data-new-habit="">
                <PlusIcon aria-hidden="true" />
                {t('newHabit')}
              </Button>
            </div>
          </div>

          {empty ?? (
            <>
              <section
                aria-label={t('summary.label')}
                className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-4"
                data-week-summary={summary.rate ?? ''}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm text-text-secondary">
                    {t('summary.text', {
                      completed: format.number(summary.completed),
                      scheduled: format.number(summary.scheduled),
                    })}
                  </p>
                  <p className="text-2xl font-semibold text-text-primary tabular-nums">
                    {summary.rate === null ? '—' : format.number(summary.rate, 'percent')}
                  </p>
                </div>
                <div
                  role="progressbar"
                  aria-label={t('summary.label')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round((summary.rate ?? 0) * 100)}
                  className="h-2 overflow-hidden rounded-full bg-surface-secondary"
                >
                  <div
                    className="h-full rounded-full bg-accent transition-[inline-size]"
                    style={{ inlineSize: `${Math.round((summary.rate ?? 0) * 100)}%` }}
                  />
                </div>
              </section>
              <HabitMatrix
                week={data}
                calendar={calendar}
                labelledBy={titleId}
                onCheckIn={checkIn}
                onAction={onAction}
              />
              <p className="text-xs text-text-secondary">{t('matrix.keyboardHint')}</p>
              {data.truncated ? (
                <p className="text-sm text-text-secondary">{t('matrix.truncated')}</p>
              ) : null}
            </>
          )}
        </>
      ) : null}

      <section className="flex flex-col gap-3">
        <Button
          variant="ghost"
          size={wide ? 'sm' : 'lg'}
          className="self-start"
          aria-expanded={showArchived}
          aria-controls="archived-habits"
          onClick={() => setShowArchived((v) => !v)}
          data-show-archived=""
        >
          {showArchived ? t('archived.hide') : t('archived.show')}
        </Button>
        {showArchived ? (
          <div id="archived-habits" className="flex flex-col gap-2">
            {archived.isPending ? (
              <Skeleton className="h-10 w-full" />
            ) : archived.isError ? (
              <QueryError error={archived.error} onRetry={() => void archived.refetch()} />
            ) : archived.data.length === 0 ? (
              <p className="text-sm text-text-secondary">{t('archived.empty')}</p>
            ) : (
              <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
                {archived.data.map((detail) => (
                  <li
                    key={detail.habit.id}
                    className="flex items-center justify-between gap-3 px-4 py-2"
                  >
                    <span className="truncate text-sm text-text-primary">{detail.habit.name}</span>
                    <Button
                      variant="outline"
                      size={wide ? 'sm' : 'lg'}
                      onClick={() => void runLifecycle(detail, 'restore')}
                      aria-label={t('archived.restoreLabel', { habit: detail.habit.name })}
                    >
                      {t('archived.restore')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </section>

      <TemplateLibrary
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        onPick={(template) => {
          setLibraryOpen(false);
          setDialog({ mode: 'template', template });
        }}
      />

      <HabitDialog
        state={dialog}
        onClose={() => setDialog(null)}
        today={data.today}
        calendar={calendar}
        categories={categories.data ?? []}
      />

      <Dialog
        open={toDelete !== null}
        onOpenChange={(open) => (open ? undefined : setToDelete(null))}
      >
        {toDelete ? (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('delete.title', { habit: toDelete.habit.name })}</DialogTitle>
              <DialogDescription>{t('delete.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline">{t('delete.cancel')}</Button>
              </DialogClose>
              <Button
                variant="danger"
                onClick={() => {
                  const row = toDelete;
                  setToDelete(null);
                  void runLifecycle(row, 'delete');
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
