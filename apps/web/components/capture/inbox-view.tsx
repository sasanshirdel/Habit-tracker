'use client';

import type { Capture } from '@habit/shared-types';
import { CAPTURE_LIMITS } from '@habit/shared-types';
import { Button, EmptyState, Skeleton, toast } from '@habit/ui';
import { BookOpenIcon, CheckSquareIcon, InboxIcon, PencilIcon, TrashIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { ApiError } from '@/lib/api/errors';
import {
  useConvertCapture,
  useDiscardCapture,
  useInbox,
  useRestoreCapture,
  useUpdateCapture,
} from '@/lib/captures/queries';
import { Link } from '@/lib/i18n/navigation';
import { CAPTURE_SHORTCUTS, openQuickCapture } from './quick-capture';

/**
 * The capture inbox (backlog P5-04, ADR-0052) at `/{locale}/inbox`: everything captured and not
 * yet sorted, newest first. Each capture can become a task (first line → title, the rest → notes)
 * or a journal entry (on the day it was captured), be edited, or be discarded. What was just done
 * stays listed above the inbox as a short note with a link to the new task or entry, or "Undo" for
 * a discard; the same text is announced politely.
 */

type Done =
  | { kind: 'task'; capture: Capture; targetId: string }
  | { kind: 'journal'; capture: Capture; targetId: string }
  | { kind: 'discarded'; capture: Capture };

const TEXTAREA =
  'min-h-24 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50';

function excerpt(text: string): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : chars.join('');
}

export function InboxView() {
  const t = useTranslations('inbox');
  const inbox = useInbox();
  const convert = useConvertCapture();
  const discard = useDiscardCapture();
  const restore = useRestoreCapture();
  const [done, setDone] = useState<Done[]>([]);
  const [announce, setAnnounce] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const items = inbox.data?.pages.flatMap((page) => page.data) ?? [];
  const waiting = inbox.data?.pages[0]?.inboxCount ?? 0;

  function failed(error: unknown) {
    const conflict =
      error instanceof ApiError && (error.code === 'VERSION_CONFLICT' || error.code === 'CONFLICT');
    toast({ title: conflict ? t('conflict') : t('failed'), variant: 'error' });
  }

  async function onConvert(capture: Capture, kind: 'task' | 'journal') {
    try {
      const result = await convert.mutateAsync({ id: capture.id, version: capture.version, kind });
      setDone((list) => [
        { kind, capture: result.capture, targetId: result.targetId },
        ...list.slice(0, 4),
      ]);
      setAnnounce(kind === 'task' ? t('madeTask') : t('addedJournal'));
    } catch (error) {
      failed(error);
    }
  }

  async function onDiscard(capture: Capture) {
    try {
      const result = await discard.mutateAsync(capture);
      setDone((list) => [{ kind: 'discarded', capture: result }, ...list.slice(0, 4)]);
      setAnnounce(t('discarded'));
    } catch (error) {
      failed(error);
    }
  }

  async function onUndo(item: Done) {
    try {
      await restore.mutateAsync(item.capture);
      setDone((list) => list.filter((d) => d !== item));
      setAnnounce(t('restored'));
    } catch (error) {
      failed(error);
    }
  }

  return (
    <div className="flex flex-col gap-4" data-capture-inbox="">
      <p role="status" className="sr-only" data-capture-announce="">
        {announce}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-text-secondary" data-capture-waiting={waiting}>
          {inbox.isPending ? '\u00a0' : t('waiting', { count: waiting })}
        </p>
        <Button
          variant="outline"
          className="h-11"
          aria-keyshortcuts={CAPTURE_SHORTCUTS}
          onClick={openQuickCapture}
        >
          {t('capture')}
        </Button>
      </div>

      {done.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label={t('recent')}>
          {done.map((item) => (
            <li
              key={`${item.kind}-${item.capture.id}`}
              data-capture-done={item.kind}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-secondary px-3 py-2 text-sm"
            >
              <span className="min-w-0">
                {item.kind === 'task'
                  ? t('madeTask')
                  : item.kind === 'journal'
                    ? t('addedJournal')
                    : t('discarded')}{' '}
                <bdi className="text-text-secondary">{excerpt(item.capture.text)}</bdi>
              </span>
              {item.kind === 'discarded' ? (
                <Button variant="ghost" className="h-11" onClick={() => void onUndo(item)}>
                  {t('undo')}
                </Button>
              ) : (
                <Link
                  href={item.kind === 'task' ? '/tasks' : `/journal?entry=${item.targetId}`}
                  className="inline-flex min-h-11 items-center px-2 text-accent underline-offset-4 hover:underline"
                >
                  {item.kind === 'task' ? t('openTasks') : t('openEntry')}
                </Link>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {inbox.isPending ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ) : inbox.isError ? (
        <p className="text-text-secondary">{t('loadFailed')}</p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<InboxIcon />}
          title={t('emptyTitle')}
          description={t('emptyDescription')}
        />
      ) : (
        <ul className="flex flex-col gap-3" aria-label={t('listLabel')}>
          {items.map((capture) => (
            <li
              key={capture.id}
              data-capture-item={capture.id}
              className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
            >
              {editing === capture.id ? (
                <EditCapture capture={capture} onDone={() => setEditing(null)} onFailed={failed} />
              ) : (
                <>
                  <CaptureText capture={capture} />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      className="h-11"
                      disabled={convert.isPending}
                      onClick={() => void onConvert(capture, 'task')}
                    >
                      <CheckSquareIcon aria-hidden="true" />
                      {t('makeTask')}
                    </Button>
                    <Button
                      variant="secondary"
                      className="h-11"
                      disabled={convert.isPending}
                      onClick={() => void onConvert(capture, 'journal')}
                    >
                      <BookOpenIcon aria-hidden="true" />
                      {t('addJournal')}
                    </Button>
                    <Button variant="ghost" className="h-11" onClick={() => setEditing(capture.id)}>
                      <PencilIcon aria-hidden="true" />
                      {t('edit')}
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-11"
                      disabled={discard.isPending}
                      onClick={() => void onDiscard(capture)}
                    >
                      <TrashIcon aria-hidden="true" />
                      {t('discard')}
                    </Button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {inbox.hasNextPage ? (
        <Button
          variant="outline"
          className="h-11 self-center"
          disabled={inbox.isFetchingNextPage}
          onClick={() => void inbox.fetchNextPage()}
        >
          {t('loadMore')}
        </Button>
      ) : null}
    </div>
  );
}

function CaptureText({ capture }: { capture: Capture }) {
  const t = useTranslations('inbox');
  const format = useFormatter();
  return (
    <div className="flex flex-col gap-1">
      <p dir="auto" className="text-start break-words whitespace-pre-wrap text-text-primary">
        {capture.text}
      </p>
      <p className="text-xs text-text-secondary">
        {t('captured', {
          when: format.dateTime(new Date(capture.createdAt), {
            dateStyle: 'medium',
            timeStyle: 'short',
          }),
        })}
      </p>
    </div>
  );
}

function EditCapture({
  capture,
  onDone,
  onFailed,
}: {
  capture: Capture;
  onDone: () => void;
  onFailed: (error: unknown) => void;
}) {
  const t = useTranslations('inbox');
  const update = useUpdateCapture();
  const [text, setText] = useState(capture.text);
  const id = `capture-edit-${capture.id}`;

  async function save() {
    const value = text.trim();
    if (value === '') return;
    try {
      await update.mutateAsync({ id: capture.id, text: value, version: capture.version });
      onDone();
    } catch (error) {
      onFailed(error);
      onDone();
    }
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label htmlFor={id} className="text-sm font-medium">
        {t('editLabel')}
      </label>
      <textarea
        id={id}
        dir="auto"
        className={TEXTAREA}
        value={text}
        maxLength={CAPTURE_LIMITS.textMaxLength}
        ref={(el) => el?.focus()}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onDone();
          }
        }}
      />
      <div className="flex gap-2">
        <Button type="submit" className="h-11" disabled={text.trim() === '' || update.isPending}>
          {t('save')}
        </Button>
        <Button type="button" variant="ghost" className="h-11" onClick={onDone}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}
