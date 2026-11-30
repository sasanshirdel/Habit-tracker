'use client';

import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Goal,
  type HabitCategory,
  type Task,
  type TaskStatus,
  type TaskTag,
} from '@habit/shared-types';
import {
  TASK_LIMITS,
  suggestsUrgent,
  taskChecklistTitleSchema,
  taskQuadrantOf,
  type TaskCreateRequest,
} from '@habit/shared-validation';
import type { CalendarSystem } from '@habit/localization';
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
  toast,
} from '@habit/ui';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type ReactNode } from 'react';
import { useForm, useWatch, type UseFormSetValue } from 'react-hook-form';
import { useErrorMessage } from '@/lib/api/error-messages';
import { applyServerFieldErrors } from '@/lib/forms/server-errors';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';
import {
  useChecklist,
  useCreateTask,
  useMoveTask,
  useSubtasks,
  useTaskLifecycle,
  useUpdateTask,
} from '@/lib/tasks/queries';
import {
  addTagName,
  defaultTaskFormValues,
  moveItem,
  TASK_FORM_FIELDS,
  taskChanges,
  taskFormResolver,
  taskFormValuesOf,
  type TaskFormValues,
} from '@/lib/tasks/task-form';
import { RemindersField, RepeatField } from './task-repeat';

export type TaskDialogState =
  { mode: 'create'; status?: TaskStatus } | { mode: 'edit'; task: Task } | null;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXTAREA =
  'min-h-16 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger md:text-sm';
const ICON_BUTTON = 'size-11 shrink-0 md:size-9';

interface Lookups {
  calendar: CalendarSystem;
  /** The user's today (profile time zone): the repeat anchor while the task has no date. */
  today: string;
  categories: readonly HabitCategory[];
  goals: readonly Goal[];
  tags: readonly TaskTag[];
}

/**
 * Create / edit a task (backlog P4-06, ADR-0043): title, notes, status, priority, start and due
 * dates (a Gregorian picker; the date is also shown in the user's calendar, Solar Hijri in fa),
 * estimated and actual minutes, category, goal, tags (chips — naming a new tag creates it), a
 * checklist (add, tick, reorder, delete) and one level of subtasks. Validated with the shared
 * `taskCreateSchema`; API field errors land on their fields. Editing sends only the changed fields
 * with the version last seen; checklist and subtask changes save at once. Full screen below `md`;
 * every control ≥ 44 px there.
 */
export function TaskDialog({
  state,
  onClose,
  ...lookups
}: Lookups & { state: TaskDialogState; onClose: () => void }) {
  const t = useTranslations('tasks.form');
  const task = state?.mode === 'edit' ? state.task : null;
  return (
    <Dialog open={state !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      {state ? (
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-2xl max-md:inset-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:max-w-none! max-md:translate-y-0 max-md:content-start max-md:rounded-none max-md:border-0 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_input]:h-11 max-md:[&_select]:h-11 max-md:pt-[calc(1.5rem+env(safe-area-inset-top))] max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))] motion-reduce:animate-none"
          data-task-dialog=""
        >
          <DialogHeader>
            <DialogTitle>{task ? t('editTitle') : t('createTitle')}</DialogTitle>
            <DialogDescription>
              {task ? t('editDescription') : t('createDescription')}
            </DialogDescription>
          </DialogHeader>
          <TaskForm
            key={task?.id ?? 'new'}
            task={task}
            initialStatus={state.mode === 'create' ? state.status : undefined}
            onDone={onClose}
            {...lookups}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function TaskForm({
  task: initial,
  initialStatus,
  onDone,
  calendar,
  today,
  categories,
  goals,
  tags: knownTags,
}: Lookups & { task: Task | null; initialStatus: TaskStatus | undefined; onDone: () => void }) {
  const t = useTranslations('tasks');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const create = useCreateTask();
  const update = useUpdateTask();
  // The task as last answered by the API: checklist writes bump its version.
  const [task, setTask] = useState<Task | null>(initial);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    control,
    setError,
    setFocus,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<TaskFormValues, unknown, TaskCreateRequest>({
    resolver: taskFormResolver,
    defaultValues: initial
      ? taskFormValuesOf(initial)
      : defaultTaskFormValues(initialStatus ? { status: initialStatus } : {}),
    mode: 'onSubmit',
    reValidateMode: 'onChange',
  });
  const startDate = useWatch({ control, name: 'startDate' });
  const dueDate = useWatch({ control, name: 'dueDate' });
  const tags = useWatch({ control, name: 'tags' });
  const checklist = useWatch({ control, name: 'checklist' });
  const recurrence = useWatch({ control, name: 'recurrence' });
  const reminders = useWatch({ control, name: 'reminders' });
  const classified = useWatch({ control, name: 'classified' });
  const urgent = useWatch({ control, name: 'urgent' });
  const important = useWatch({ control, name: 'important' });
  const quadrant = classified ? taskQuadrantOf(urgent, important) : null;
  // A hint only: a due date within two days suggests "urgent"; it is never ticked for the user.
  const dueSoon = !(classified && urgent) && DATE.test(dueDate) && suggestsUrgent(dueDate, today);
  const anchor = (DATE.test(dueDate) ? dueDate : DATE.test(startDate) ? startDate : null) ?? today;

  const fieldError = (field: keyof TaskFormValues): string | undefined =>
    errors[field] ? t(`form.errors.${field}` as 'form.errors.title') : undefined;
  const dateHint = (value: string) =>
    value && DATE.test(value) ? longDate(value, locale, calendar) : t('form.dateHint');
  // An archived goal can stay linked, so keep the current one in the options.
  const goalOptions =
    initial?.goal && !goals.some((goal) => goal.id === initial.goalId)
      ? [{ id: initial.goalId as string, title: initial.goal.title }, ...goals]
      : goals;

  const onSubmit = handleSubmit(async (body) => {
    setFormError(null);
    try {
      if (!task) {
        await create.mutateAsync(body);
        toast({ title: t('toast.created', { name: body.title }), variant: 'success' });
      } else {
        const changes = taskChanges(task, body);
        if (Object.keys(changes).length > 0) {
          await update.mutateAsync({
            id: task.id,
            body: { ...changes, expectedVersion: task.version },
          });
        }
        toast({ title: t('toast.saved', { name: body.title }), variant: 'success' });
      }
      onDone();
    } catch (error) {
      if (applyServerFieldErrors(error, { setError, setFocus }, [...TASK_FORM_FIELDS])) return;
      setFormError(errorMessage(error));
    }
  });

  return (
    <form
      noValidate
      onSubmit={(event) => (isSubmitting ? event.preventDefault() : void onSubmit(event))}
      aria-busy={isSubmitting}
      className="flex flex-col gap-5"
    >
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      {errors.root ? <Alert tone="danger">{t('form.errors.root')}</Alert> : null}

      <Field label={t('form.title')} error={fieldError('title')} name="title">
        {(props) => <Input {...props} dir="auto" autoComplete="off" {...register('title')} />}
      </Field>

      <Field
        label={t('form.notes')}
        hint={t('form.notesHint')}
        error={fieldError('notes')}
        name="notes"
      >
        {(props) => (
          <textarea {...props} dir="auto" rows={3} className={TEXTAREA} {...register('notes')} />
        )}
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('form.status')} error={fieldError('status')} name="status">
          {(props) => (
            <NativeSelect {...props} {...register('status')}>
              {TASK_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {t(`statuses.${value}`)}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t('form.priority')} error={fieldError('priority')} name="priority">
          {(props) => (
            <NativeSelect {...props} {...register('priority')}>
              {TASK_PRIORITIES.map((value) => (
                <option key={value} value={value}>
                  {t(`priorities.${value}`)}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
      </div>

      <fieldset
        className="flex flex-col gap-2 rounded-lg border border-border p-3"
        data-task-eisenhower=""
      >
        <legend className="px-1 text-sm font-medium text-text-primary">
          {t('form.eisenhower')}
        </legend>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
          <input
            type="checkbox"
            className="size-5 shrink-0 accent-accent"
            data-task-classify=""
            {...register('classified')}
          />
          <span>{t('form.classify')}</span>
        </label>
        {classified ? (
          <div className="flex flex-col gap-2 ps-7">
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-accent"
                  data-task-urgent=""
                  {...register('urgent')}
                />
                <span>{t('form.urgent')}</span>
              </label>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-accent"
                  data-task-important=""
                  {...register('important')}
                />
                <span>{t('form.important')}</span>
              </label>
            </div>
            <p className="text-sm text-text-primary" data-task-quadrant={quadrant ?? ''}>
              {t('form.quadrantIs', { zone: t(`quadrants.${quadrant ?? 'unclassified'}`) })}
            </p>
          </div>
        ) : null}
        {dueSoon ? (
          <p className="text-sm text-danger" data-task-urgency-hint="">
            {t('form.dueSoon')}
          </p>
        ) : null}
        <p className="text-xs text-text-secondary">{t('form.classifyHint')}</p>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('form.startDate')}
          hint={dateHint(startDate)}
          error={fieldError('startDate')}
          name="startDate"
        >
          {(props) => (
            <Input
              {...props}
              type="date"
              dir="ltr"
              className="text-start"
              {...register('startDate')}
            />
          )}
        </Field>
        <Field
          label={t('form.dueDate')}
          hint={dateHint(dueDate)}
          error={fieldError('dueDate')}
          name="dueDate"
        >
          {(props) => (
            <Input
              {...props}
              type="date"
              dir="ltr"
              className="text-start"
              {...register('dueDate')}
            />
          )}
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('form.estimatedMinutes')}
          error={fieldError('estimatedMinutes')}
          name="estimatedMinutes"
        >
          {(props) => (
            <Input
              {...props}
              dir="ltr"
              className="text-start"
              inputMode="numeric"
              {...register('estimatedMinutes')}
            />
          )}
        </Field>
        <Field
          label={t('form.actualMinutes')}
          error={fieldError('actualMinutes')}
          name="actualMinutes"
        >
          {(props) => (
            <Input
              {...props}
              dir="ltr"
              className="text-start"
              inputMode="numeric"
              {...register('actualMinutes')}
            />
          )}
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('form.category')} error={fieldError('categoryId')} name="categoryId">
          {(props) => (
            <NativeSelect {...props} {...register('categoryId')}>
              <option value="">{t('form.noCategory')}</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        {initial?.parentId ? null : (
          <Field label={t('form.goal')} error={fieldError('goalId')} name="goalId">
            {(props) => (
              <NativeSelect {...props} {...register('goalId')}>
                <option value="">{t('form.noGoal')}</option>
                {goalOptions.map((goal) => (
                  <option key={goal.id} value={goal.id}>
                    {goal.title}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
      </div>

      <TagsField tags={tags} known={knownTags} setValue={setValue} error={fieldError('tags')} />

      {initial?.parentId ? null : (
        <RepeatField
          rule={recurrence}
          anchor={anchor}
          hasDate={DATE.test(dueDate) || DATE.test(startDate)}
          calendar={calendar}
          error={fieldError('recurrence')}
          onChange={(rule) =>
            setValue('recurrence', rule, { shouldDirty: true, shouldValidate: false })
          }
        />
      )}

      <RemindersField
        reminders={reminders}
        hasDue={DATE.test(dueDate)}
        error={fieldError('reminders')}
        onChange={(next) =>
          setValue('reminders', next, { shouldDirty: true, shouldValidate: false })
        }
      />

      {task ? (
        <LiveChecklist task={task} onTask={setTask} />
      ) : (
        <DraftChecklist items={checklist} setValue={setValue} />
      )}

      {task ? (
        task.parentId === null ? (
          <Subtasks parent={task} />
        ) : null
      ) : (
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-medium text-text-primary">{t('form.subtasks')}</h3>
          <p className="text-sm text-text-secondary">{t('form.subtasksLater')}</p>
        </section>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" className="max-md:h-11" onClick={onDone}>
          {t('form.cancel')}
        </Button>
        <Button
          type="submit"
          className="max-md:h-11"
          aria-disabled={isSubmitting || undefined}
          data-submit=""
        >
          {isSubmitting ? t('form.saving') : task ? t('form.save') : t('form.create')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Tag chips: type a name and press Enter (or "Add tag"); known tags are suggested. */
function TagsField({
  tags,
  known,
  setValue,
  error,
}: {
  tags: string[];
  known: readonly TaskTag[];
  setValue: UseFormSetValue<TaskFormValues>;
  error: string | undefined;
}) {
  const t = useTranslations('tasks.form');
  const id = useId();
  const [draft, setDraft] = useState('');
  const add = () => {
    setValue('tags', addTagName(tags, draft), { shouldDirty: true, shouldValidate: false });
    setDraft('');
  };
  return (
    <div className="flex flex-col gap-2" data-field="tags">
      <Label htmlFor={id}>{t('tags')}</Label>
      {tags.length > 0 ? (
        <ul className="flex flex-wrap gap-2" data-tag-chips="">
          {tags.map((name) => (
            <li
              key={name}
              className="inline-flex items-center gap-1 rounded-full border border-border-strong ps-3 text-sm"
              data-tag-chip={name}
            >
              <span dir="auto">{name}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-11 rounded-full md:size-8"
                aria-label={t('tagRemove', { name })}
                onClick={() =>
                  setValue(
                    'tags',
                    tags.filter((tag) => tag !== name),
                    { shouldDirty: true },
                  )
                }
              >
                <XIcon aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Input
          id={id}
          dir="auto"
          list={`${id}-known`}
          value={draft}
          maxLength={TASK_LIMITS.tagNameMaxLength}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            add();
          }}
          data-tag-input=""
        />
        <Button type="button" variant="outline" onClick={add} data-tag-add="">
          {t('tagAdd')}
        </Button>
      </div>
      <datalist id={`${id}-known`}>
        {known.map((tag) => (
          <option key={tag.id} value={tag.name} />
        ))}
      </datalist>
      <p id={`${id}-hint`} className="text-sm text-text-secondary">
        {t('tagsHint')}
      </p>
      {error ? (
        <p id={`${id}-error`} data-slot="field-error" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface ChecklistRow {
  key: string;
  title: string;
  done: boolean;
}

/** The checklist's rows and its "new item" field (shared by the draft and the live list). */
function ChecklistEditor({
  rows,
  busy,
  onAdd,
  onToggle,
  onMove,
  onRemove,
}: {
  rows: readonly ChecklistRow[];
  busy: boolean;
  onAdd: (title: string) => boolean | Promise<boolean>;
  onToggle: (index: number, done: boolean) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove: (index: number) => void;
}) {
  const t = useTranslations('tasks.form');
  const id = useId();
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  const add = async () => {
    if (!taskChecklistTitleSchema.safeParse(draft).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (await onAdd(draft)) setDraft('');
  };
  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${id}-title`} data-checklist="">
      <h3 id={`${id}-title`} className="text-sm font-medium text-text-primary">
        {t('checklist')}
      </h3>
      {rows.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('checklistEmpty')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((row, index) => (
            <li key={row.key} className="flex items-center gap-1" data-checklist-item={row.title}>
              <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 md:min-h-9">
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-accent"
                  checked={row.done}
                  onChange={(event) => onToggle(index, event.target.checked)}
                />
                <span
                  dir="auto"
                  className={
                    row.done ? 'break-words text-text-secondary line-through' : 'break-words'
                  }
                >
                  {row.title}
                </span>
              </label>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={ICON_BUTTON}
                aria-label={t('itemUp', { name: row.title })}
                disabled={index === 0 || busy}
                onClick={() => onMove(index, -1)}
              >
                <ArrowUpIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={ICON_BUTTON}
                aria-label={t('itemDown', { name: row.title })}
                disabled={index === rows.length - 1 || busy}
                onClick={() => onMove(index, 1)}
              >
                <ArrowDownIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={ICON_BUTTON}
                aria-label={t('itemRemove', { name: row.title })}
                disabled={busy}
                onClick={() => onRemove(index)}
              >
                <Trash2Icon aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          dir="auto"
          aria-label={t('checklistNew')}
          value={draft}
          maxLength={TASK_LIMITS.checklistItemMaxLength}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void add();
          }}
          data-checklist-input=""
        />
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void add()}
          data-checklist-add=""
        >
          <PlusIcon aria-hidden="true" />
          {t('checklistAdd')}
        </Button>
      </div>
      {invalid ? (
        <p id={`${id}-error`} className="text-sm text-danger">
          {t('errors.checklistItem')}
        </p>
      ) : null}
    </section>
  );
}

/** A new task's checklist: kept in the form and sent with the task. */
function DraftChecklist({
  items,
  setValue,
}: {
  items: TaskFormValues['checklist'];
  setValue: UseFormSetValue<TaskFormValues>;
}) {
  const put = (next: TaskFormValues['checklist']) =>
    setValue('checklist', next, { shouldDirty: true });
  return (
    <ChecklistEditor
      rows={items.map((item, index) => ({ key: `${index}-${item.title}`, ...item }))}
      busy={false}
      onAdd={(title) => {
        if (items.length >= TASK_LIMITS.checklistMax) return false;
        put([...items, { title: title.trim(), done: false }]);
        return true;
      }}
      onToggle={(index, done) =>
        put(items.map((item, i) => (i === index ? { ...item, done } : item)))
      }
      onMove={(index, delta) => put(moveItem(items, index, delta))}
      onRemove={(index) => put(items.filter((_, i) => i !== index))}
    />
  );
}

/** An existing task's checklist: every change saves at once (ticks show before the answer). */
function LiveChecklist({ task, onTask }: { task: Task; onTask: (task: Task) => void }) {
  const t = useTranslations('tasks');
  const errorMessage = useErrorMessage();
  const checklist = useChecklist();
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const run = async (write: Parameters<typeof checklist.mutateAsync>[0]): Promise<boolean> => {
    try {
      onTask(await checklist.mutateAsync(write));
      return true;
    } catch (error) {
      toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });
      return false;
    } finally {
      setTicks({});
    }
  };
  const items = task.checklist;
  return (
    <ChecklistEditor
      rows={items.map((item) => ({
        key: item.id,
        title: item.title,
        done: ticks[item.id] ?? item.done,
      }))}
      busy={checklist.isPending}
      onAdd={(title) => run({ kind: 'add', task, title })}
      onToggle={(index, done) => {
        const item = items[index];
        if (!item) return;
        setTicks((current) => ({ ...current, [item.id]: done }));
        void run({ kind: 'toggle', task, itemId: item.id, done });
      }}
      onMove={(index, delta) =>
        void run({
          kind: 'order',
          task,
          itemIds: moveItem(items, index, delta).map((item) => item.id),
        })
      }
      onRemove={(index) => {
        const item = items[index];
        if (item) void run({ kind: 'remove', task, itemId: item.id });
      }}
    />
  );
}

/** One level of subtasks: add by title, tick done (optimistic), delete. */
function Subtasks({ parent }: { parent: Task }) {
  const t = useTranslations('tasks');
  const id = useId();
  const errorMessage = useErrorMessage();
  const subtasks = useSubtasks(parent.id);
  const create = useCreateTask();
  const move = useMoveTask();
  const lifecycle = useTaskLifecycle();
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const failed = (error: unknown) =>
    toast({ title: t('toast.actionFailed'), description: errorMessage(error), variant: 'error' });

  const add = async () => {
    const title = draft.trim();
    if (title === '' || title.length > TASK_LIMITS.titleMaxLength) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    try {
      await create.mutateAsync({ title, parentId: parent.id });
      setDraft('');
    } catch (error) {
      failed(error);
    }
  };

  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${id}-title`} data-subtasks="">
      <h3 id={`${id}-title`} className="text-sm font-medium text-text-primary">
        {t('form.subtasks')}
      </h3>
      {subtasks.data && subtasks.data.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {subtasks.data.map((sub) => {
            const done = ticks[sub.id] ?? sub.status === 'completed';
            return (
              <li key={sub.id} className="flex items-center gap-1" data-subtask={sub.title}>
                <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 md:min-h-9">
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-accent"
                    checked={done}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setTicks((current) => ({ ...current, [sub.id]: next }));
                      move.mutate(
                        { task: sub, status: next ? 'completed' : 'todo' },
                        { onError: failed, onSettled: () => setTicks({}) },
                      );
                    }}
                  />
                  <span
                    dir="auto"
                    className={
                      done ? 'break-words text-text-secondary line-through' : 'break-words'
                    }
                  >
                    {sub.title}
                  </span>
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={ICON_BUTTON}
                  aria-label={t('form.subtaskRemove', { name: sub.title })}
                  onClick={() =>
                    lifecycle.mutate({ task: sub, action: 'delete' }, { onError: failed })
                  }
                >
                  <Trash2Icon aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : subtasks.isPending ? null : (
        <p className="text-sm text-text-secondary">{t('form.subtasksEmpty')}</p>
      )}
      <div className="flex gap-2">
        <Input
          dir="auto"
          aria-label={t('form.subtaskNew')}
          value={draft}
          maxLength={TASK_LIMITS.titleMaxLength}
          aria-invalid={invalid || undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void add();
          }}
          data-subtask-input=""
        />
        <Button
          type="button"
          variant="outline"
          disabled={create.isPending}
          onClick={() => void add()}
          data-subtask-add=""
        >
          <PlusIcon aria-hidden="true" />
          {t('form.subtaskAdd')}
        </Button>
      </div>
      {invalid ? <p className="text-sm text-danger">{t('form.errors.title')}</p> : null}
    </section>
  );
}

interface FieldControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

function Field({
  label,
  hint,
  error,
  name,
  children,
}: {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  name: string;
  children: (props: FieldControlProps) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [error && errorId, hint && hintId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="flex flex-col gap-2" data-field={name}>
      <Label htmlFor={id}>{label}</Label>
      {children({
        id,
        ...(error ? { 'aria-invalid': true as const } : {}),
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      })}
      {hint ? (
        <p id={hintId} className="text-sm text-text-secondary">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} data-slot="field-error" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
