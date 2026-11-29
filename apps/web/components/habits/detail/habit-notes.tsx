'use client';

import type { HabitNote } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { HABIT_LIMITS, habitNoteBodySchema } from '@habit/shared-validation';
import { Alert, Button, Input, Label, toast } from '@habit/ui';
import { LockIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { longDate } from '@/lib/habits/format';
import {
  useCreateNote,
  useDeleteNote,
  useHabitNotes,
  useUpdateNote,
} from '@/lib/habits/detail-queries';
import type { Locale } from '@/lib/i18n/config';
import { formatInstant } from './habit-activity';

const TEXTAREA =
  'min-h-24 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger md:text-sm';

/** The shared rule (1..5000 characters after trimming): an error key, or `null` when valid. */
function bodyError(text: string): 'required' | 'tooLong' | 'invalid' | null {
  const parsed = habitNoteBodySchema.safeParse(text);
  if (parsed.success) return null;
  if (text.trim() === '') return 'required';
  if ([...text.trim()].length > HABIT_LIMITS.noteMaxLength) return 'tooLong';
  return 'invalid';
}

/**
 * Private notes of the habit detail page (backlog P3-09, ADR-0037): add a note (optionally about
 * one day, not after today), read them newest first, edit and delete. Only the owner can read
 * them (the API answers 404 to anyone else); the text is shown as written (`dir="auto"`, line
 * breaks kept) and never as HTML.
 */
export function HabitNotes({
  habitId,
  today,
  timeZone,
  calendar,
  locale,
  readOnly,
}: {
  habitId: string;
  today: string;
  timeZone: string;
  calendar: CalendarSystem;
  locale: Locale;
  readOnly: boolean;
}) {
  const t = useTranslations('habits.detail.notes');
  const errorMessage = useErrorMessage();
  const id = useId();
  const notes = useHabitNotes(habitId);
  const create = useCreateNote(habitId);
  const [text, setText] = useState('');
  const [day, setDay] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problem = bodyError(text);
    if (problem) {
      setError(t(`errors.${problem}`, { max: HABIT_LIMITS.noteMaxLength }));
      return;
    }
    if (day && day > today) {
      setError(t('errors.future'));
      return;
    }
    setFormError(null);
    try {
      await create.mutateAsync({ body: text, localDate: day || null });
      setText('');
      setDay('');
      toast({ title: t('saved'), variant: 'success' });
    } catch (err) {
      setFormError(errorMessage(err));
    }
  };

  const items = notes.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div className="flex flex-col gap-4" data-habit-notes="">
      <p className="flex items-center gap-1.5 text-xs text-text-secondary">
        <LockIcon aria-hidden="true" className="size-3.5" />
        {t('private')}
      </p>
      {readOnly ? null : (
        <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
          {formError ? <Alert tone="danger">{formError}</Alert> : null}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-body`}>{t('label')}</Label>
            <textarea
              id={`${id}-body`}
              dir="auto"
              className={TEXTAREA}
              value={text}
              maxLength={HABIT_LIMITS.noteMaxLength + 100}
              placeholder={t('placeholder')}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
              }}
            />
            {error ? (
              <p id={`${id}-error`} data-slot="field-error" className="text-sm text-danger">
                {error}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-day`}>{t('aboutDay')}</Label>
              <Input
                id={`${id}-day`}
                type="date"
                dir="ltr"
                className="w-auto max-md:h-11"
                max={today}
                value={day}
                onChange={(e) => {
                  setDay(e.target.value);
                  setError(null);
                }}
              />
            </div>
            <Button
              type="submit"
              className="max-md:h-11"
              disabled={create.isPending}
              data-add-note=""
            >
              {create.isPending ? t('saving') : t('add')}
            </Button>
          </div>
        </form>
      )}
      {notes.isPending ? (
        <p className="text-sm text-text-secondary">{t('loading')}</p>
      ) : notes.isError ? (
        <Alert tone="danger">{errorMessage(notes.error)}</Alert>
      ) : items.length === 0 ? (
        <p className="text-sm text-text-secondary" data-notes-empty="">
          {t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label={t('listLabel')}>
          {items.map((note) => (
            <NoteItem
              key={note.id}
              note={note}
              habitId={habitId}
              timeZone={timeZone}
              calendar={calendar}
              locale={locale}
              readOnly={readOnly}
            />
          ))}
        </ul>
      )}
      {notes.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start max-md:h-11"
          disabled={notes.isFetchingNextPage}
          onClick={() => void notes.fetchNextPage()}
        >
          {t('more')}
        </Button>
      ) : null}
    </div>
  );
}

function NoteItem({
  note,
  habitId,
  timeZone,
  calendar,
  locale,
  readOnly,
}: {
  note: HabitNote;
  habitId: string;
  timeZone: string;
  calendar: CalendarSystem;
  locale: Locale;
  readOnly: boolean;
}) {
  const t = useTranslations('habits.detail.notes');
  const errorMessage = useErrorMessage();
  const id = useId();
  const update = useUpdateNote(habitId);
  const remove = useDeleteNote(habitId);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [text, setText] = useState(note.body);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const problem = bodyError(text);
    if (problem) {
      setError(t(`errors.${problem}`, { max: HABIT_LIMITS.noteMaxLength }));
      return;
    }
    try {
      await update.mutateAsync({
        id: note.id,
        body: { body: text, expectedVersion: note.version },
      });
      setEditing(false);
      toast({ title: t('saved'), variant: 'success' });
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  const destroy = async () => {
    try {
      await remove.mutateAsync(note.id);
      toast({ title: t('deleted'), variant: 'success' });
    } catch (err) {
      toast({ title: t('failed'), description: errorMessage(err), variant: 'error' });
    }
  };

  return (
    <li className="flex flex-col gap-2 rounded-lg border border-border p-3" data-note={note.id}>
      <p className="text-xs text-text-secondary">
        {note.localDate
          ? t('forDay', { day: longDate(note.localDate, locale, calendar) })
          : t('general')}
        {' · '}
        <time dateTime={note.createdAt}>
          {formatInstant(note.createdAt, locale, calendar, timeZone)}
        </time>
        {note.version > 1 ? ` · ${t('edited')}` : ''}
      </p>
      {editing ? (
        <form noValidate onSubmit={(e) => void save(e)} className="flex flex-col gap-2">
          <Label htmlFor={`${id}-edit`} className="sr-only">
            {t('editLabel')}
          </Label>
          <textarea
            id={`${id}-edit`}
            dir="auto"
            autoFocus
            className={TEXTAREA}
            value={text}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
          />
          {error ? (
            <p id={`${id}-error`} data-slot="field-error" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button type="submit" size="sm" className="max-md:h-11" disabled={update.isPending}>
              {t('save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:h-11"
              onClick={() => {
                setEditing(false);
                setText(note.body);
                setError(null);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <p dir="auto" className="text-sm break-words whitespace-pre-wrap text-text-primary">
          {note.body}
        </p>
      )}
      {readOnly || editing ? null : confirming ? (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label={t('confirmDelete')}
        >
          <span className="text-sm text-text-primary">{t('confirmDelete')}</span>
          <Button size="sm" variant="danger" className="max-md:h-11" onClick={() => void destroy()}>
            {t('delete')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="max-md:h-11"
            onClick={() => setConfirming(false)}
          >
            {t('keep')}
          </Button>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="max-md:h-11"
            onClick={() => setEditing(true)}
          >
            {t('edit')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="max-md:h-11"
            onClick={() => setConfirming(true)}
          >
            {t('delete')}
          </Button>
        </div>
      )}
    </li>
  );
}
