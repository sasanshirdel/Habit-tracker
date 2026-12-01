'use client';

import type {
  JournalCalendar,
  JournalEntry,
  JournalEntryList,
  JournalTagList,
} from '@habit/shared-types';
import type { JournalEntryCreateInput, JournalEntryUpdateInput } from '@habit/shared-validation';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the journal (backlog P5-03, ADR-0051) over `/journal`. UX only: the API scopes
 * every read to the owner, validates, searches and highlights. Journal content is never sent
 * anywhere else (no analytics, no logs).
 */

export const journalKey = ['journal'] as const;
const listKey = ['journal', 'entries'] as const;
const entryKey = (id: string) => ['journal', 'entry', id] as const;
const calendarKey = ['journal', 'calendar'] as const;
const tagsKey = ['journal', 'tags'] as const;
export const JOURNAL_PAGE_SIZE = 20;

export interface JournalFilters {
  q?: string;
  tag?: string;
  from?: string;
  to?: string;
  mood?: number;
}

export function useJournalEntries(filters: JournalFilters, enabled = true) {
  const query = Object.fromEntries(
    Object.entries(filters).filter(([, v]) => v !== undefined && v !== ''),
  ) as Record<string, string | number>;
  return useInfiniteQuery({
    queryKey: [...listKey, query] as const,
    queryFn: ({ pageParam, signal }) =>
      api.get<JournalEntryList>('/journal/entries', {
        query: { ...query, limit: JOURNAL_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useJournalEntry(id: string | null) {
  return useQuery({
    queryKey: entryKey(id ?? ''),
    queryFn: ({ signal }) => api.get<JournalEntry>(`/journal/entries/${id}`, { signal }),
    enabled: id !== null,
    staleTime: 0,
  });
}

/** Reads the current server copy of an entry (conflict handling), bypassing the cache. */
export function fetchJournalEntry(id: string): Promise<JournalEntry> {
  return api.get<JournalEntry>(`/journal/entries/${id}`);
}

export function useJournalCalendar(from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: [...calendarKey, from, to] as const,
    queryFn: ({ signal }) =>
      api.get<JournalCalendar>('/journal/calendar', { query: { from, to }, signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useJournalTags(enabled = true) {
  return useQuery({
    queryKey: tagsKey,
    queryFn: ({ signal }) => api.get<JournalTagList>('/journal/tags', { signal }),
    enabled,
  });
}

/** After any write: lists, calendar and tags refresh in the background. */
function useInvalidateLists() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: listKey }),
      queryClient.invalidateQueries({ queryKey: calendarKey }),
      queryClient.invalidateQueries({ queryKey: tagsKey }),
    ]);
}

export function useCreateJournalEntry() {
  const invalidate = useInvalidateLists();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: JournalEntryCreateInput) => api.post<JournalEntry>('/journal/entries', body),
    onSuccess: (entry) => {
      queryClient.setQueryData(entryKey(entry.id), entry);
      void invalidate();
    },
  });
}

export function useUpdateJournalEntry() {
  const invalidate = useInvalidateLists();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: JournalEntryUpdateInput & { id: string }) =>
      api.patch<JournalEntry>(`/journal/entries/${id}`, body),
    onSuccess: (entry) => {
      queryClient.setQueryData(entryKey(entry.id), entry);
      void invalidate();
    },
  });
}

export function useDeleteJournalEntry() {
  const invalidate = useInvalidateLists();
  return useMutation({
    mutationFn: (entry: Pick<JournalEntry, 'id' | 'version'>) =>
      api.delete<void>(`/journal/entries/${entry.id}`, {
        query: { expectedVersion: entry.version },
      }),
    onSettled: () => void invalidate(),
  });
}
