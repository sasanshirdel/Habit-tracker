'use client';

import type { GoalLinkedHabit, GoalLinkedTask, GoalLinks } from '@habit/shared-types';
import { taskTitleSchema } from '@habit/shared-validation';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  EmptyState,
  Input,
  Label,
  Skeleton,
  cn,
  toast,
} from '@habit/ui';
import { useQueryClient } from '@tanstack/react-query';
import { CheckIcon, LinkIcon, PlusIcon, UnlinkIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { QueryError } from '@/components/status/query-error';
import { api } from '@/lib/api/api';
import { useErrorMessage } from '@/lib/api/error-messages';
import {
  useGoalLinkWrite,
  useGoalLinks,
  useUnlinkedHabits,
  useUnlinkedTasks,
  type GoalLinkWrite,
} from '@/lib/goals/links-queries';
import { longDate } from '@/lib/habits/format';
import { Link } from '@/lib/i18n/navigation';
import type { GoalDisplay } from './goal-milestones';

/**
 * What contributes to a goal (backlog P4-03, ADR-0042): its linked habits and tasks, read from
 * `GET /goals/{goalId}/links`, with the task completion count the API computes. Habits open their
 * page; tasks can be ticked off (optimistic) and a new linked task added inline. "Link" opens a
 * picker of the user's habits or tasks that contribute to no goal; "Unlink" clears `goalId` on the
 * habit or task. Archived goals are read-only (no link controls). Every control is ≥ 44 px.
 */
export function GoalLinksPanel({
  goalId,
  goalTitle,
  display,
}: {
  goalId: string;
  goalTitle: string;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.links');
  const links = useGoalLinks(goalId);
  if (links.isError) {
    return <QueryError error={links.error} onRetry={() => void links.refetch()} />;
  }
  if (links.isPending) {
    return (
      <div aria-busy="true" className="grid gap-6 lg:grid-cols-2">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  return (
    <div className="grid gap-6 lg:grid-cols-2" data-goal-links="">
      <HabitsSection links={links.data} goalTitle={goalTitle} display={display} />
      <TasksSection links={links.data} goalTitle={goalTitle} display={display} />
    </div>
  );
}

function Section({
  title,
  action,
  children,
  name,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  name: string;
}) {
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      data-section={name}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-text-primary">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function useLinkRun() {
  const t = useTranslations('goals.links');
  const errorMessage = useErrorMessage();
  const write = useGoalLinkWrite();
  const run = async (change: GoalLinkWrite, name: string): Promise<boolean> => {
    try {
      await write.mutateAsync(change);
      toast({
        title: change.goalId === null ? t('toast.unlinked', { name }) : t('toast.linked', { name }),
        variant: 'success',
      });
      return true;
    } catch (error) {
      toast({ title: t('toast.failed'), description: errorMessage(error), variant: 'error' });
      return false;
    }
  };
  return { run, pending: write.isPending };
}

function UnlinkButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-11 shrink-0"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      data-link-remove=""
    >
      <UnlinkIcon aria-hidden="true" />
    </Button>
  );
}

function HabitsSection({
  links,
  goalTitle,
  display,
}: {
  links: GoalLinks;
  goalTitle: string;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.links');
  const { run, pending } = useLinkRun();
  return (
    <Section
      name="linked-habits"
      title={t('habits.title')}
      action={
        display.readOnly ? null : (
          <LinkPicker kind="habit" goalId={links.goalId} goalTitle={goalTitle} />
        )
      }
    >
      {links.habits.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('habits.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {links.habits.map((habit) => (
            <HabitItem
              key={habit.id}
              habit={habit}
              readOnly={display.readOnly}
              busy={pending}
              onUnlink={() =>
                void run(
                  { kind: 'habit', id: habit.id, goalId: null, expectedVersion: habit.version },
                  habit.name,
                )
              }
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function HabitItem({
  habit,
  readOnly,
  busy,
  onUnlink,
}: {
  habit: GoalLinkedHabit;
  readOnly: boolean;
  busy: boolean;
  onUnlink: () => void;
}) {
  const t = useTranslations('goals.links');
  return (
    <li
      className="flex items-center gap-1 rounded-md border border-border p-1"
      data-linked-habit={habit.id}
    >
      <Link
        href={`/habits/${habit.id}`}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-sm font-medium text-text-primary outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50"
      >
        <span className="min-w-0 break-words" dir="auto">
          {habit.name}
        </span>
        {habit.archivedAt ? (
          <span className="inline-flex min-h-6 items-center rounded-full border border-border px-2 py-0.5 text-xs font-medium whitespace-nowrap text-text-secondary">
            {t('archived')}
          </span>
        ) : null}
      </Link>
      {readOnly ? null : (
        <UnlinkButton
          label={t('unlink', { name: habit.name })}
          disabled={busy}
          onClick={onUnlink}
        />
      )}
    </li>
  );
}

function TasksSection({
  links,
  goalTitle,
  display,
}: {
  links: GoalLinks;
  goalTitle: string;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.links');
  const { run, pending } = useLinkRun();
  const { total, completed } = links.taskCounts;
  return (
    <Section
      name="linked-tasks"
      title={t('tasks.title')}
      action={
        display.readOnly ? null : (
          <LinkPicker kind="task" goalId={links.goalId} goalTitle={goalTitle} />
        )
      }
    >
      {total > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-text-primary" data-task-count="">
            {t('tasks.count', { completed, total })}
          </p>
          <div
            role="progressbar"
            aria-label={t('tasks.progressLabel')}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={completed}
            className="h-2 overflow-hidden rounded-full bg-surface-secondary"
          >
            <div
              className="h-full rounded-full bg-accent"
              style={{ inlineSize: `${Math.round((completed / total) * 100)}%` }}
            />
          </div>
        </div>
      ) : null}
      {links.tasks.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('tasks.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {links.tasks.map((task) => (
            <TaskItem
              key={task.id}
              task={task}
              display={display}
              busy={pending}
              onUnlink={() =>
                void run(
                  { kind: 'task', id: task.id, goalId: null, expectedVersion: task.version },
                  task.title,
                )
              }
            />
          ))}
        </ul>
      )}
      {display.readOnly ? null : <NewTaskForm goalId={links.goalId} />}
    </Section>
  );
}

function TaskItem({
  task,
  display,
  busy,
  onUnlink,
}: {
  task: GoalLinkedTask;
  display: GoalDisplay;
  busy: boolean;
  onUnlink: () => void;
}) {
  const t = useTranslations('goals.links');
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const checkId = useId();
  // The box follows the click at once; the server's answer (or a failure) then settles it.
  const [optimistic, setOptimistic] = useState<boolean | null>(null);
  const done = optimistic ?? task.status === 'completed';
  const readOnly = display.readOnly || task.archivedAt !== null;
  const toggle = async (next: boolean) => {
    setOptimistic(next);
    try {
      await api.patch(`/tasks/${task.id}`, {
        status: next ? 'completed' : 'todo',
        expectedVersion: task.version,
      });
    } catch (error) {
      toast({ title: t('toast.failed'), description: errorMessage(error), variant: 'error' });
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['goals', 'links'] });
      setOptimistic(null);
    }
  };
  return (
    <li
      className="flex flex-wrap items-start gap-1 rounded-md border border-border p-1"
      data-linked-task={task.id}
      data-done={done ? 'true' : 'false'}
    >
      <span className="relative flex size-11 shrink-0 items-center justify-center">
        <input
          id={checkId}
          type="checkbox"
          className="peer absolute inset-0 size-11 cursor-pointer appearance-none rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 disabled:cursor-default"
          checked={done}
          disabled={readOnly || task.status === 'cancelled'}
          aria-label={t('tasks.done', { title: task.title })}
          onChange={(event) => void toggle(event.target.checked)}
          data-task-toggle=""
        />
        <span
          aria-hidden="true"
          className="pointer-events-none flex size-5 items-center justify-center rounded border border-border-strong text-accent-foreground peer-checked:border-accent peer-checked:bg-accent peer-checked:[&>svg]:opacity-100 peer-disabled:opacity-60"
        >
          <CheckIcon className="size-3.5 opacity-0" strokeWidth={3} />
        </span>
      </span>
      <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1 py-2.5">
        <span
          className={cn(
            'text-sm font-medium break-words',
            done || task.status === 'cancelled'
              ? 'text-text-secondary line-through'
              : 'text-text-primary',
          )}
          dir="auto"
        >
          {task.title}
        </span>
        <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-secondary">
          <span>{t(`tasks.statuses.${task.status}`)}</span>
          {task.dueDate ? (
            <span>
              {t('tasks.due', { when: longDate(task.dueDate, display.locale, display.calendar) })}
            </span>
          ) : null}
          {task.subtasks.total > 0 ? (
            <span>
              {t('tasks.subtasks', {
                completed: task.subtasks.completed,
                total: task.subtasks.total,
              })}
            </span>
          ) : null}
          {task.archivedAt ? <span>{t('archived')}</span> : null}
        </span>
      </div>
      {display.readOnly ? null : (
        <UnlinkButton
          label={t('unlink', { name: task.title })}
          disabled={busy}
          onClick={onUnlink}
        />
      )}
    </li>
  );
}

/** A new task that contributes to this goal (title only; the rest is edited elsewhere). */
function NewTaskForm({ goalId }: { goalId: string }) {
  const t = useTranslations('goals.links');
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [title, setTitle] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = taskTitleSchema.safeParse(title);
    if (!parsed.success) {
      setInvalid(true);
      return;
    }
    setBusy(true);
    try {
      await api.post('/tasks', { title: parsed.data, goalId });
      setTitle('');
      setInvalid(false);
      toast({ title: t('toast.taskAdded', { name: parsed.data }), variant: 'success' });
      await queryClient.invalidateQueries({ queryKey: ['goals', 'links'] });
    } catch (error) {
      toast({ title: t('toast.failed'), description: errorMessage(error), variant: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-1.5" onSubmit={(event) => void submit(event)} noValidate>
      <Label htmlFor={inputId}>{t('tasks.newLabel')}</Label>
      <div className="flex gap-2">
        <Input
          id={inputId}
          value={title}
          maxLength={200}
          dir="auto"
          className="min-h-11 flex-1"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${inputId}-error` : undefined}
          onChange={(event) => setTitle(event.target.value)}
          data-new-task-title=""
        />
        <Button
          type="submit"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          data-new-task=""
        >
          <PlusIcon aria-hidden="true" />
          {t('tasks.add')}
        </Button>
      </div>
      {invalid ? (
        <p id={`${inputId}-error`} className="text-xs text-danger">
          {t('tasks.titleError')}
        </p>
      ) : null}
    </form>
  );
}

/** Picker of the user's habits or top-level tasks that contribute to no goal yet. */
function LinkPicker({
  kind,
  goalId,
  goalTitle,
}: {
  kind: 'habit' | 'task';
  goalId: string;
  goalTitle: string;
}) {
  const t = useTranslations('goals.links');
  const [open, setOpen] = useState(false);
  const { run, pending } = useLinkRun();
  const habits = useUnlinkedHabits(open && kind === 'habit');
  const tasks = useUnlinkedTasks(open && kind === 'task');
  const query = kind === 'habit' ? habits : tasks;
  const items =
    kind === 'habit'
      ? (habits.data ?? []).map((h) => ({ id: h.id, name: h.name, version: h.version }))
      : (tasks.data ?? []).map((task) => ({
          id: task.id,
          name: task.title,
          version: task.version,
        }));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-11" data-link-picker={kind}>
          <LinkIcon aria-hidden="true" />
          {t(`${kind}s.link`)}
        </Button>
      </DialogTrigger>
      {open ? (
        <DialogContent closeLabel={t('close')} className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t(`${kind}s.pickerTitle`, { goal: goalTitle })}</DialogTitle>
            <DialogDescription>{t('pickerDescription')}</DialogDescription>
          </DialogHeader>
          {query.isError ? (
            <QueryError error={query.error} onRetry={() => void query.refetch()} />
          ) : query.isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : items.length === 0 ? (
            <EmptyState title={t(`${kind}s.pickerEmpty`)} />
          ) : (
            <ul className="flex flex-col gap-1" data-link-options={kind}>
              {items.map((item) => (
                <li key={item.id}>
                  <Button
                    variant="ghost"
                    className="min-h-11 w-full justify-start text-start"
                    disabled={pending}
                    data-link-option={item.id}
                    onClick={() =>
                      void run(
                        { kind, id: item.id, goalId, expectedVersion: item.version },
                        item.name,
                      ).then((ok) => {
                        if (ok) setOpen(false);
                      })
                    }
                  >
                    <PlusIcon aria-hidden="true" />
                    <span className="min-w-0 break-words" dir="auto">
                      {item.name}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
