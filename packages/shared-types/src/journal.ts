/**
 * Journal (backlog P5-03, ADR-0051): private-by-default entries with tags, Persian-aware search
 * and calendar history (PRD §3.6). Journal content never reaches logs, analytics or admin views.
 */

export const JOURNAL_LIMITS = {
  titleMaxLength: 200,
  bodyMaxLength: 20_000,
  tagNameMaxLength: 40,
  tagsPerEntryMax: 20,
  tagsPerUserMax: 500,
  moodMin: 1,
  moodMax: 5,
  searchMaxLength: 200,
  listDefault: 20,
  listMax: 50,
  /** Longest `from`..`to` span of a calendar read, in days. */
  calendarMaxDays: 92,
} as const;

/** A tag on an entry. */
export interface JournalTagRef {
  id: string;
  name: string;
}

/** One journal entry, as read by its owner. */
export interface JournalEntry {
  id: string;
  /** The local date the entry is about (`YYYY-MM-DD`); several entries may share a day. */
  entryDate: string;
  title: string | null;
  body: string;
  /** Optional mood 1 (very low) … 5 (very good). */
  mood: number | null;
  /** By name. */
  tags: JournalTagRef[];
  /** Send as `expectedVersion` on an edit (409 `VERSION_CONFLICT` when stale). */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** A match range inside a text (UTF-16 offsets, end exclusive). */
export interface JournalTextRange {
  start: number;
  end: number;
}

/** A short excerpt of an entry's body, with the search matches in it. */
export interface JournalSnippet {
  text: string;
  ranges: JournalTextRange[];
  cutStart: boolean;
  cutEnd: boolean;
}

/** An entry in a list: everything but the full body, plus a snippet. */
export interface JournalEntrySummary extends Omit<JournalEntry, 'body'> {
  snippet: JournalSnippet;
  /** Search matches in the title (empty without `q`). */
  titleRanges: JournalTextRange[];
  /** Body length in characters. */
  bodyLength: number;
}

/** Answer of `GET /journal/entries`. */
export interface JournalEntryList {
  data: JournalEntrySummary[];
  page: { nextCursor: string | null; hasMore: boolean; limit: number };
}

/** One day with entries in `GET /journal/calendar`. */
export interface JournalCalendarDay {
  date: string;
  count: number;
}

/** Answer of `GET /journal/calendar?from&to`: the days with at least one entry. */
export interface JournalCalendar {
  from: string;
  to: string;
  days: JournalCalendarDay[];
}

/** One of the user's journal tags. */
export interface JournalTag {
  id: string;
  name: string;
  entryCount: number;
  createdAt: string;
}

/** Answer of `GET /journal/tags` (by name). */
export interface JournalTagList {
  data: JournalTag[];
}
