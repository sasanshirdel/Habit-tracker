'use client';

import { localDateAt } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import { JOURNAL_LIMITS, type JournalEntrySummary } from '@habit/shared-types';
import { Button, EmptyState, Input, Label, NativeSelect, Skeleton } from '@habit/ui';
import { NotebookPenIcon, PlusIcon, SearchIcon, XIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { WellbeingPrompt } from '@/components/wellbeing/wellbeing-prompt';
import { usePreferences } from '@/lib/account/preferences';
import type { PeriodOptions } from '@/lib/habits/detail';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';
import { usePathname, useRouter } from '@/lib/i18n/navigation';
import { useJournalEntries, useJournalEntry, useJournalTags } from '@/lib/journal/queries';
import { Highlighted } from './highlighted';
import { JournalCalendar } from './journal-calendar';
import { JournalEditor } from './journal-editor';
import { MOODS, type Mood } from './mood-picker';

const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Search waits this long after the last keystroke. */
export const JOURNAL_SEARCH_DELAY_MS = 300;

/**
 * The journal screen (backlog P5-03, ADR-0051): search (Persian-aware, matches highlighted), tag /
 * mood / day filters, the month calendar of days with entries, the list (newest first), and the
 * editor (`?entry=new` or `?entry=<id>`). Filters live in the URL (`q`, `tag`, `mood`, `date`), so
 * a view can be reloaded or shared with yourself. The journal is private: nothing here is sent
 * to analytics.
 */
export function JournalView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const prefs = usePreferences();
  const timeZone = prefs.data?.timezone ?? 'UTC';
  const calendar: CalendarSystem = prefs.data?.calendar ?? 'gregorian';
  const weekStart = prefs.data?.weekStart ?? 'monday';
  const options = useMemo<PeriodOptions>(() => ({ calendar, weekStart }), [calendar, weekStart]);
  const today = localDateAt(new Date(), timeZone);
  const entryParam = params.get('entry');
  const dateParam = params.get('date');
  const selected = dateParam && LOCAL_DATE.test(dateParam) ? dateParam : null;

  const navigate = (changes: Record<string, string | null>, push = false) => {
    const query = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') query.delete(key);
      else query.set(key, value);
    }
    const href = query.size > 0 ? `${pathname}?${query.toString()}` : pathname;
    if (push) router.push(href, { scroll: true });
    else router.replace(href, { scroll: false });
  };

  if (!prefs.isSuccess && !prefs.isError) {
    return <LoadingBlock />;
  }

  if (entryParam === 'new' || (entryParam && UUID.test(entryParam))) {
    return (
      <EntryScreen
        id={entryParam === 'new' ? null : entryParam}
        date={selected ?? today}
        calendar={calendar}
        onClose={() => navigate({ entry: null })}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <WellbeingPrompt />
      <JournalBrowser
        today={today}
        selected={selected}
        options={options}
        params={params}
        navigate={navigate}
      />
    </div>
  );
}

function LoadingBlock() {
  const t = useTranslations('journal');
  return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <span className="sr-only">{t('loading')}</span>
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function EntryScreen({
  id,
  date,
  calendar,
  onClose,
}: {
  id: string | null;
  date: string;
  calendar: CalendarSystem;
  onClose: () => void;
}) {
  const entry = useJournalEntry(id);
  if (id === null) {
    return (
      <JournalEditor key="new" entry={null} date={date} calendar={calendar} onClose={onClose} />
    );
  }
  if (entry.isError) return <QueryError error={entry.error} onRetry={() => void entry.refetch()} />;
  if (!entry.data) return <LoadingBlock />;
  return (
    <JournalEditor key={id} entry={entry.data} date={date} calendar={calendar} onClose={onClose} />
  );
}

function JournalBrowser({
  today,
  selected,
  options,
  params,
  navigate,
}: {
  today: string;
  selected: string | null;
  options: PeriodOptions;
  params: URLSearchParams;
  navigate: (changes: Record<string, string | null>, push?: boolean) => void;
}) {
  const t = useTranslations('journal');
  const locale = useLocale() as Locale;
  const ids = useId();
  const q = params.get('q') ?? '';
  const tagParam = params.get('tag');
  const tag = tagParam && UUID.test(tagParam) ? tagParam : undefined;
  const moodParam = Number(params.get('mood'));
  const mood = (MOODS as readonly number[]).includes(moodParam) ? (moodParam as Mood) : undefined;
  const [text, setText] = useState(q);
  const tags = useJournalTags();
  const filters = {
    ...(q.trim() ? { q: q.trim() } : {}),
    ...(tag ? { tag } : {}),
    ...(mood ? { mood } : {}),
    ...(selected ? { from: selected, to: selected } : {}),
  };
  const filtered = Object.keys(filters).length > 0;
  const entries = useJournalEntries(filters);
  const items = entries.data?.pages.flatMap((p) => p.data) ?? [];

  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  });
  const pendingSearch = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Debounced search: the URL (and the query) follows the box.
  useEffect(() => {
    if (text.trim() === q.trim()) return;
    const handle = setTimeout(
      () => navigateRef.current({ q: text.trim() || null }),
      JOURNAL_SEARCH_DELAY_MS,
    );
    pendingSearch.current = handle;
    return () => clearTimeout(handle);
  }, [text, q]);
  /**
   * Opens the editor. The search box's pending text goes along, and the pending debounced write
   * is cancelled: it was built from the URL before `?entry=` and would replace the editor's URL.
   */
  const openEntry = (entry: string) => {
    clearTimeout(pendingSearch.current);
    navigate({ entry, q: text.trim() || null }, true);
  };

  return (
    <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_20rem] md:items-start" data-journal="">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Label htmlFor={`${ids}-q`}>{t('search.label')}</Label>
            <div className="relative">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-text-secondary"
              />
              <Input
                id={`${ids}-q`}
                type="search"
                value={text}
                maxLength={JOURNAL_LIMITS.searchMaxLength}
                placeholder={t('search.placeholder')}
                // The box keeps the page's direction (the icon's padding stays on its side, even
                // while empty); each query still reads in its own direction.
                className="min-h-11 ps-9 [unicode-bidi:plaintext]"
                onChange={(e) => setText(e.target.value)}
              />
            </div>
          </div>
          <Button
            type="button"
            className="min-h-11 gap-2"
            onClick={() => openEntry('new')}
            data-journal-new=""
          >
            <PlusIcon aria-hidden="true" className="size-4" />
            {t('new')}
          </Button>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${ids}-tag`}>{t('filters.tag')}</Label>
            <NativeSelect
              id={`${ids}-tag`}
              className="min-h-11"
              value={tag ?? ''}
              onChange={(e) => navigate({ tag: e.target.value || null })}
            >
              <option value="">{t('filters.allTags')}</option>
              {(tags.data?.data ?? []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${ids}-mood`}>{t('filters.mood')}</Label>
            <NativeSelect
              id={`${ids}-mood`}
              className="min-h-11"
              value={mood ? String(mood) : ''}
              onChange={(e) => navigate({ mood: e.target.value || null })}
            >
              <option value="">{t('filters.anyMood')}</option>
              {MOODS.map((m) => (
                <option key={m} value={m}>
                  {t(`mood.levels.${m}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          {selected && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 gap-2"
              aria-label={t('filters.clearDay', {
                day: longDate(selected, locale, options.calendar),
              })}
              onClick={() => navigate({ date: null })}
              data-journal-day-filter={selected}
            >
              {longDate(selected, locale, options.calendar)}
              <XIcon aria-hidden="true" className="size-4" />
            </Button>
          )}
          {filtered && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => {
                setText('');
                navigate({ q: null, tag: null, mood: null, date: null });
              }}
            >
              {t('filters.clear')}
            </Button>
          )}
        </div>
      </div>

      <aside className="md:col-start-2 md:row-span-2 md:row-start-1">
        <JournalCalendar
          today={today}
          selected={selected}
          options={options}
          onSelect={(date) => navigate({ date })}
        />
      </aside>

      <div className="flex min-w-0 flex-col gap-3">
        {entries.isError ? (
          <QueryError error={entries.error} onRetry={() => void entries.refetch()} />
        ) : !entries.data ? (
          <LoadingBlock />
        ) : items.length === 0 ? (
          filtered ? (
            <EmptyState
              data-journal-empty="filtered"
              icon={<SearchIcon />}
              title={t('list.noMatches')}
              description={t('list.noMatchesHint')}
            />
          ) : (
            <EmptyState
              data-journal-empty="none"
              icon={<NotebookPenIcon />}
              title={t('empty.title')}
              description={t('empty.description')}
              action={
                <Button type="button" className="min-h-11" onClick={() => openEntry('new')}>
                  {t('empty.action')}
                </Button>
              }
            />
          )
        ) : (
          <>
            <h2 className="sr-only">{t('list.label')}</h2>
            <ul className="flex flex-col gap-3" aria-busy={entries.isFetching} data-journal-list="">
              {items.map((item) => (
                <li key={item.id}>
                  <EntryCard
                    item={item}
                    calendar={options.calendar}
                    onOpen={() => openEntry(item.id)}
                  />
                </li>
              ))}
            </ul>
            {entries.hasNextPage && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 self-center"
                disabled={entries.isFetchingNextPage}
                onClick={() => void entries.fetchNextPage()}
              >
                {t('list.more')}
              </Button>
            )}
          </>
        )}
        <p className="text-xs text-text-secondary">{t('privacy')}</p>
      </div>
    </div>
  );
}

function EntryCard({
  item,
  calendar,
  onOpen,
}: {
  item: JournalEntrySummary;
  calendar: CalendarSystem;
  onOpen: () => void;
}) {
  const t = useTranslations('journal');
  const locale = useLocale() as Locale;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-entry={item.id}
      className="flex w-full flex-col gap-2 rounded-lg border border-border bg-surface p-4 text-start outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50"
    >
      <span className="flex flex-wrap items-baseline justify-between gap-2">
        <span dir="auto" className="font-semibold text-text-primary">
          {item.title ? (
            <Highlighted text={item.title} ranges={item.titleRanges} />
          ) : (
            t('list.untitled')
          )}
        </span>
        <span className="text-xs text-text-secondary">
          {longDate(item.entryDate, locale, calendar)}
        </span>
      </span>
      {item.snippet.text && (
        <span dir="auto" className="line-clamp-3 text-sm text-text-secondary" data-snippet="">
          {item.snippet.cutStart && '… '}
          <Highlighted text={item.snippet.text} ranges={item.snippet.ranges} />
          {item.snippet.cutEnd && ' …'}
        </span>
      )}
      {(item.tags.length > 0 || item.mood !== null) && (
        <span className="flex flex-wrap items-center gap-2 text-xs">
          {item.mood !== null && (
            <span className="rounded-full bg-surface-secondary px-2 py-0.5 text-text-primary">
              {t('mood.value', { name: t(`mood.levels.${item.mood as Mood}`) })}
            </span>
          )}
          {item.tags.map((tag) => (
            <span
              key={tag.id}
              dir="auto"
              className="rounded-full border border-border px-2 py-0.5 text-text-secondary"
            >
              #{tag.name}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}
