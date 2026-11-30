'use client';

import type { CalendarSystem } from '@habit/localization';
import {
  PLANNER_BLOCK_KINDS,
  type PlannerBlock,
  type PlannerBlockKind,
  type Task,
} from '@habit/shared-types';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  NativeSelect,
} from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import type { Locale } from '@/lib/i18n/config';
import { fromTimeInput, toTimeInput } from '@/lib/planner/grid';
import { shortDate } from '@/lib/tasks/format';

/** What the dialog edits: a new free block, a task to schedule, or an existing block. */
export type BlockDialogState =
  | { mode: 'create'; date: string; startMinute: number; endMinute: number }
  | { mode: 'schedule'; task: Task; date: string; startMinute: number; endMinute: number }
  | { mode: 'edit'; block: PlannerBlock };

export interface BlockDraft {
  kind: PlannerBlockKind;
  title: string;
  date: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  notes: string | null;
}

const BUFFER_OPTIONS = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120] as const;
const TEXTAREA =
  'min-h-16 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 md:text-sm';

function initial(state: BlockDialogState): BlockDraft {
  if (state.mode === 'edit') {
    const b = state.block;
    return {
      kind: b.kind,
      title: b.title,
      date: b.date,
      startMinute: b.startMinute,
      endMinute: b.endMinute,
      bufferBeforeMinutes: b.bufferBeforeMinutes,
      bufferAfterMinutes: b.bufferAfterMinutes,
      notes: b.notes,
    };
  }
  return {
    kind: state.mode === 'schedule' ? 'task' : 'focus',
    title: state.mode === 'schedule' ? state.task.title : '',
    date: state.date,
    startMinute: state.startMinute,
    endMinute: state.endMinute,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    notes: null,
  };
}

/**
 * Create, schedule ("Schedule…" on a task) or edit / move ("Move to…") one block (backlog P4-07,
 * ADR-0045): kind, title, date, start and end, buffers and notes. The touch and keyboard-free path
 * to everything the grid's drag does. Conflicts are not checked here: the plan shows them.
 */
export function BlockDialog({
  state,
  calendar,
  pending,
  error,
  onSave,
  onDelete,
  onClose,
}: {
  state: BlockDialogState | null;
  calendar: CalendarSystem;
  pending: boolean;
  error: string | null;
  onSave: (draft: BlockDraft) => void;
  onDelete: (block: PlannerBlock) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner');
  return (
    <Dialog open={state !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent closeLabel={t('dialog.close')} data-planner-block-dialog="">
        {state && (
          <BlockForm
            key={state.mode === 'edit' ? state.block.id : `${state.mode}-${state.date}`}
            state={state}
            calendar={calendar}
            pending={pending}
            error={error}
            onSave={onSave}
            onDelete={onDelete}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function BlockForm({
  state,
  calendar,
  pending,
  error,
  onSave,
  onDelete,
  onClose,
}: {
  state: BlockDialogState;
  calendar: CalendarSystem;
  pending: boolean;
  error: string | null;
  onSave: (draft: BlockDraft) => void;
  onDelete: (block: PlannerBlock) => void;
  onClose: () => void;
}) {
  const t = useTranslations('planner');
  const locale = useLocale() as Locale;
  const id = useId();
  const [draft, setDraft] = useState<BlockDraft>(() => initial(state));
  const [problem, setProblem] = useState<string | null>(null);
  const isTask = draft.kind === 'task';
  const taskTitle =
    state.mode === 'schedule'
      ? state.task.title
      : state.mode === 'edit'
        ? (state.block.task?.title ?? state.block.title)
        : null;
  const set = <K extends keyof BlockDraft>(key: K, value: BlockDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.endMinute <= draft.startMinute) {
      setProblem(t('dialog.endBeforeStart'));
      return;
    }
    if (!isTask && draft.title.trim() === '') {
      setProblem(t('dialog.titleRequired'));
      return;
    }
    setProblem(null);
    onSave(draft);
  };

  const title =
    state.mode === 'edit'
      ? t('dialog.editTitle')
      : state.mode === 'schedule'
        ? t('dialog.scheduleTitle', { title: state.task.title })
        : t('dialog.createTitle');
  // Kinds a block may take: a task block stays a task block (or becomes a free one); a new free
  // block cannot become a task block here (schedule a task from the tray instead).
  const kinds =
    state.mode === 'schedule'
      ? (['task'] as const)
      : state.mode === 'edit' && state.block.kind === 'task'
        ? PLANNER_BLOCK_KINDS
        : PLANNER_BLOCK_KINDS.filter((k) => k !== 'task');

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{t('dialog.description')}</DialogDescription>
      </DialogHeader>
      {(problem ?? error) && (
        <Alert tone="danger" role="alert">
          {problem ?? error}
        </Alert>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-kind`}>{t('dialog.kind')}</Label>
          <NativeSelect
            id={`${id}-kind`}
            className="min-h-11"
            value={draft.kind}
            disabled={kinds.length === 1}
            onChange={(e) => set('kind', e.target.value as PlannerBlockKind)}
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {t(`kinds.${k}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        {isTask ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-text-primary">{t('dialog.task')}</span>
            <span className="flex min-h-11 items-center text-sm text-text-secondary">
              {taskTitle}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-title`}>{t('dialog.title')}</Label>
            <Input
              id={`${id}-title`}
              className="min-h-11"
              dir="auto"
              maxLength={200}
              value={draft.title}
              onChange={(e) => set('title', e.target.value)}
            />
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-date`}>{t('dialog.date')}</Label>
          <Input
            id={`${id}-date`}
            type="date"
            className="min-h-11"
            value={draft.date}
            onChange={(e) => e.target.value && set('date', e.target.value)}
          />
          <span className="text-xs text-text-secondary" data-planner-dialog-date="">
            {shortDate(draft.date, locale, calendar)}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-start`}>{t('dialog.start')}</Label>
            <Input
              id={`${id}-start`}
              type="time"
              step={900}
              className="min-h-11"
              value={toTimeInput(draft.startMinute)}
              onChange={(e) => {
                const m = fromTimeInput(e.target.value);
                if (m !== null) set('startMinute', m);
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-end`}>{t('dialog.end')}</Label>
            <Input
              id={`${id}-end`}
              type="time"
              step={900}
              className="min-h-11"
              value={toTimeInput(draft.endMinute)}
              onChange={(e) => {
                const m = fromTimeInput(e.target.value);
                if (m !== null) set('endMinute', m === 0 ? 1440 : m);
              }}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-before`}>{t('dialog.bufferBefore')}</Label>
          <NativeSelect
            id={`${id}-before`}
            className="min-h-11"
            value={draft.bufferBeforeMinutes}
            onChange={(e) => set('bufferBeforeMinutes', Number(e.target.value))}
          >
            {BUFFER_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {t('dialog.minutesOption', { minutes: m })}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-after`}>{t('dialog.bufferAfter')}</Label>
          <NativeSelect
            id={`${id}-after`}
            className="min-h-11"
            value={draft.bufferAfterMinutes}
            onChange={(e) => set('bufferAfterMinutes', Number(e.target.value))}
          >
            {BUFFER_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {t('dialog.minutesOption', { minutes: m })}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-notes`}>{t('dialog.notes')}</Label>
        <textarea
          id={`${id}-notes`}
          dir="auto"
          rows={2}
          maxLength={2000}
          className={TEXTAREA}
          value={draft.notes ?? ''}
          onChange={(e) => set('notes', e.target.value === '' ? null : e.target.value)}
        />
      </div>
      <DialogFooter className="gap-2">
        {state.mode === 'edit' && (
          <Button
            type="button"
            variant="danger"
            className="min-h-11 sm:me-auto"
            disabled={pending}
            onClick={() => onDelete(state.block)}
          >
            {t('dialog.delete')}
          </Button>
        )}
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {t('dialog.cancel')}
        </Button>
        <Button type="submit" className="min-h-11" disabled={pending}>
          {t('dialog.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
