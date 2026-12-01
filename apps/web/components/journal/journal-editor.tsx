'use client';

import type { CalendarSystem } from '@habit/localization';
import { JOURNAL_LIMITS, type JournalEntry } from '@habit/shared-types';
import { journalTagKey } from '@habit/shared-validation';
import { Alert, Button, cn, Input, Label, toast } from '@habit/ui';
import { ArrowLeftIcon, XIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';
import {
  fetchJournalEntry,
  useCreateJournalEntry,
  useDeleteJournalEntry,
  useJournalTags,
  useUpdateJournalEntry,
} from '@/lib/journal/queries';
import { DictationButton } from '@/components/voice/dictation-button';
import { MoodPicker } from './mood-picker';

/** Autosave waits this long after the last change. */
export const JOURNAL_AUTOSAVE_DELAY_MS = 800;

const TEXTAREA =
  'min-h-64 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 md:text-sm md:leading-6';

export interface JournalDraft {
  entryDate: string;
  title: string;
  body: string;
  mood: number | null;
  tags: string[];
}

type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict' | 'gone';

export const draftOf = (entry: JournalEntry | null, date: string): JournalDraft => ({
  entryDate: entry?.entryDate ?? date,
  title: entry?.title ?? '',
  body: entry?.body ?? '',
  mood: entry?.mood ?? null,
  tags: entry?.tags.map((t) => t.name) ?? [],
});

const isBlank = (d: JournalDraft) =>
  d.title.trim() === '' && d.body.trim() === '' && d.mood === null && d.tags.length === 0;

/**
 * The journal editor (backlog P5-03, ADR-0051): title, body (`dir="auto"`, so Persian and English
 * lines each read in their own direction), mood, tags and date. Changes autosave a moment after
 * typing stops: the first save creates the entry, later saves send `expectedVersion`. When the
 * entry changed elsewhere (another tab or device), the save is refused (409) and the editor offers
 * to load the newer version or to keep this one (which then overwrites it on purpose).
 */
export function JournalEditor({
  entry,
  date,
  calendar,
  onClose,
}: {
  entry: JournalEntry | null;
  date: string;
  calendar: CalendarSystem;
  onClose: () => void;
}) {
  const t = useTranslations('journal');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const create = useCreateJournalEntry();
  const update = useUpdateJournalEntry();
  const remove = useDeleteJournalEntry();
  const tags = useJournalTags();
  const ids = useId();
  const [draft, setDraft] = useState<JournalDraft>(() => draftOf(entry, date));
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tagText, setTagText] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(entry?.id ?? null);
  const draftRef = useRef(draft);
  const idRef = useRef<string | null>(entry?.id ?? null);
  const versionRef = useRef<number | null>(entry?.version ?? null);
  const savedRef = useRef<JournalDraft>(draftOf(entry, date));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const pending = useRef(false);
  const stateRef = useRef<SaveState>('idle');

  const setState = (next: SaveState) => {
    stateRef.current = next;
    setSaveState(next);
  };

  const persist = async (): Promise<boolean> => {
    if (inFlight.current) {
      pending.current = true;
      return inFlight.current;
    }
    const run = (async () => {
      const current = draftRef.current;
      const saved = savedRef.current;
      if (JSON.stringify(current) === JSON.stringify(saved)) return true;
      if (idRef.current === null && isBlank(current)) return true;
      setState('saving');
      try {
        const body = {
          entryDate: current.entryDate,
          title: current.title,
          body: current.body,
          mood: current.mood,
          tags: current.tags,
        };
        const result =
          idRef.current === null
            ? await create.mutateAsync(body)
            : await update.mutateAsync({
                id: idRef.current,
                expectedVersion: versionRef.current ?? 1,
                ...body,
              });
        idRef.current = result.id;
        versionRef.current = result.version;
        savedRef.current = current;
        setEntryId(result.id);
        setState('saved');
        return true;
      } catch (error) {
        if (isApiError(error) && error.code === 'VERSION_CONFLICT') setState('conflict');
        else if (isApiError(error) && error.code === 'NOT_FOUND') setState('gone');
        else {
          setSaveError(errorMessage(error));
          setState('error');
        }
        return false;
      }
    })();
    inFlight.current = run;
    const ok = await run;
    inFlight.current = null;
    if (pending.current) {
      pending.current = false;
      if (stateRef.current === 'saved' || stateRef.current === 'saving') return persist();
    }
    return ok;
  };
  const persistRef = useRef(persist);
  useEffect(() => {
    persistRef.current = persist;
  });

  // Unmounting (leaving the page) saves what is still waiting.
  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
        void persistRef.current();
      }
    },
    [],
  );

  const change = (patch: Partial<JournalDraft>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
    if (stateRef.current === 'conflict' || stateRef.current === 'gone') return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void persistRef.current();
    }, JOURNAL_AUTOSAVE_DELAY_MS);
  };

  const flush = async (): Promise<boolean> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (stateRef.current === 'conflict' || stateRef.current === 'gone') return false;
    return persistRef.current();
  };

  const onDone = async () => {
    if (await flush()) onClose();
  };

  /** Conflict: take the newer server copy (this edit is dropped). */
  const reloadTheirs = async () => {
    if (!idRef.current) return;
    try {
      const server = await fetchJournalEntry(idRef.current);
      const next = draftOf(server, date);
      versionRef.current = server.version;
      savedRef.current = next;
      draftRef.current = next;
      setDraft(next);
      setState('saved');
    } catch (error) {
      setSaveError(errorMessage(error));
      setState('error');
    }
  };

  /** Conflict: keep this edit — save it over the newer version, on purpose. */
  const keepMine = async () => {
    if (!idRef.current) return;
    try {
      const server = await fetchJournalEntry(idRef.current);
      versionRef.current = server.version;
      savedRef.current = draftOf(server, date);
      setState('saving');
      await persistRef.current();
    } catch (error) {
      setSaveError(errorMessage(error));
      setState('error');
    }
  };

  const onDelete = async () => {
    if (!idRef.current) {
      onClose();
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    try {
      await remove.mutateAsync({ id: idRef.current, version: versionRef.current ?? 1 });
      toast({ variant: 'success', title: t('toast.deleted') });
      onClose();
    } catch (error) {
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') setState('conflict');
      else toast({ variant: 'error', title: t('toast.failed'), description: errorMessage(error) });
      setConfirmDelete(false);
    }
  };

  const addTag = (raw: string) => {
    const name = raw
      .normalize('NFKC')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, JOURNAL_LIMITS.tagNameMaxLength);
    setTagText('');
    if (name === '') return;
    const key = journalTagKey(name);
    if (draftRef.current.tags.some((tag) => journalTagKey(tag) === key)) return;
    if (draftRef.current.tags.length >= JOURNAL_LIMITS.tagsPerEntryMax) {
      toast({
        variant: 'error',
        title: t('editor.tooManyTags', { max: JOURNAL_LIMITS.tagsPerEntryMax }),
      });
      return;
    }
    change({ tags: [...draftRef.current.tags, name] });
  };

  const onTagKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '،') {
      event.preventDefault();
      addTag(tagText);
    } else if (event.key === 'Backspace' && tagText === '' && draft.tags.length > 0) {
      change({ tags: draft.tags.slice(0, -1) });
    }
  };

  const statusText =
    saveState === 'saving'
      ? t('save.saving')
      : saveState === 'saved'
        ? t('save.saved')
        : saveState === 'error'
          ? t('save.error')
          : t('save.idle');
  const bodyLength = draft.body.length;

  return (
    <section
      className="flex flex-col gap-5"
      aria-labelledby={`${ids}-heading`}
      data-journal-editor=""
      data-entry-id={entryId ?? ''}
      data-save-state={saveState}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 gap-2 ps-2"
          onClick={() => void onDone()}
        >
          <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          {t('editor.back')}
        </Button>
        <p
          className="text-sm text-text-secondary"
          role="status"
          aria-live="polite"
          data-save-status=""
        >
          {statusText}
          {saveState === 'error' && saveError ? ` ${saveError}` : ''}
        </p>
      </div>

      <h2 id={`${ids}-heading`} className="text-xl font-semibold text-text-primary">
        {entryId ? t('editor.editTitle') : t('editor.newTitle')}
      </h2>

      {saveState === 'conflict' && (
        <Alert tone="danger" data-journal-conflict="">
          <div className="flex flex-col gap-3">
            <p className="font-medium">{t('conflict.title')}</p>
            <p>{t('conflict.description')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => void reloadTheirs()}
              >
                {t('conflict.reload')}
              </Button>
              <Button type="button" className="min-h-11" onClick={() => void keepMine()}>
                {t('conflict.keepMine')}
              </Button>
            </div>
          </div>
        </Alert>
      )}
      {saveState === 'gone' && (
        <Alert tone="danger">
          <div className="flex flex-col gap-3">
            <p>{t('conflict.gone')}</p>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 self-start"
              onClick={onClose}
            >
              {t('editor.back')}
            </Button>
          </div>
        </Alert>
      )}
      {saveState === 'error' && (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          onClick={() => void flush()}
        >
          {t('save.retry')}
        </Button>
      )}

      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_14rem]">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-title`}>{t('editor.titleLabel')}</Label>
          <Input
            id={`${ids}-title`}
            dir="auto"
            value={draft.title}
            maxLength={JOURNAL_LIMITS.titleMaxLength}
            placeholder={t('editor.titlePlaceholder')}
            className="min-h-11"
            onChange={(e) => change({ title: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-date`}>{t('editor.date')}</Label>
          <Input
            id={`${ids}-date`}
            type="date"
            required
            value={draft.entryDate}
            className="min-h-11"
            aria-describedby={`${ids}-date-text`}
            onChange={(e) => {
              if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) change({ entryDate: e.target.value });
            }}
          />
          <span
            id={`${ids}-date-text`}
            className="text-xs text-text-secondary"
            data-entry-date={draft.entryDate}
          >
            {longDate(draft.entryDate, locale, calendar)}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${ids}-body`}>{t('editor.bodyLabel')}</Label>
        <textarea
          id={`${ids}-body`}
          dir="auto"
          className={TEXTAREA}
          value={draft.body}
          maxLength={JOURNAL_LIMITS.bodyMaxLength}
          placeholder={t('editor.bodyPlaceholder')}
          aria-describedby={`${ids}-count`}
          onChange={(e) => change({ body: e.target.value })}
        />
        <DictationButton
          target={() => document.getElementById(`${ids}-body`) as HTMLTextAreaElement | null}
          maxLength={JOURNAL_LIMITS.bodyMaxLength}
          onInsert={(body) => change({ body })}
        />
        <span
          id={`${ids}-count`}
          className={cn(
            'text-xs text-text-secondary',
            bodyLength > JOURNAL_LIMITS.bodyMaxLength * 0.9 && 'text-text-primary',
          )}
        >
          {t('editor.characters', { count: bodyLength, max: JOURNAL_LIMITS.bodyMaxLength })}
        </span>
      </div>

      <MoodPicker value={draft.mood} onChange={(mood) => change({ mood })} />

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${ids}-tag`}>{t('editor.tags')}</Label>
        {draft.tags.length > 0 && (
          <ul className="flex flex-wrap gap-2" aria-label={t('editor.tags')}>
            {draft.tags.map((tag) => (
              <li
                key={journalTagKey(tag)}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-secondary ps-3 text-sm text-text-primary"
                data-tag={tag}
              >
                <span dir="auto">{tag}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-11 rounded-full md:size-8"
                  aria-label={t('editor.removeTag', { name: tag })}
                  onClick={() => change({ tags: draft.tags.filter((x) => x !== tag) })}
                >
                  <XIcon aria-hidden="true" className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex gap-2">
          <Input
            id={`${ids}-tag`}
            dir="auto"
            value={tagText}
            list={`${ids}-tag-options`}
            maxLength={JOURNAL_LIMITS.tagNameMaxLength}
            placeholder={t('editor.tagPlaceholder')}
            aria-describedby={`${ids}-tag-hint`}
            className="min-h-11"
            onChange={(e) => setTagText(e.target.value)}
            onKeyDown={onTagKey}
          />
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => addTag(tagText)}
          >
            {t('editor.addTag')}
          </Button>
        </div>
        <datalist id={`${ids}-tag-options`}>
          {(tags.data?.data ?? []).map((tag) => (
            <option key={tag.id} value={tag.name} />
          ))}
        </datalist>
        <span id={`${ids}-tag-hint`} className="text-xs text-text-secondary">
          {t('editor.tagHint')}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button
          type="button"
          className="min-h-11"
          onClick={() => void onDone()}
          data-journal-done=""
        >
          {t('editor.done')}
        </Button>
        {confirmDelete ? (
          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('editor.confirmDelete')}
          >
            <span className="text-sm text-text-primary">{t('editor.confirmDelete')}</span>
            <Button
              type="button"
              variant="danger"
              className="min-h-11"
              onClick={() => void onDelete()}
            >
              {t('editor.confirmDeleteYes')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => setConfirmDelete(false)}
            >
              {t('editor.cancel')}
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 ms-auto"
            onClick={() => setConfirmDelete(true)}
          >
            {t('editor.delete')}
          </Button>
        )}
      </div>
      <p className="text-xs text-text-secondary">{t('privacy')}</p>
    </section>
  );
}
