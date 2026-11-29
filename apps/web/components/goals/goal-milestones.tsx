'use client';

import type { CalendarSystem } from '@habit/localization';
import { GOAL_MILESTONE_MAX, type GoalMilestone, type GoalProgress } from '@habit/shared-types';
import {
  GOAL_PROGRESS_LIMITS,
  goalDateSchema,
  goalMilestoneDescriptionSchema,
  goalMilestoneTitleSchema,
} from '@habit/shared-validation';
import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  cn,
  toast,
} from '@habit/ui';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { moved, parseMilestoneAmount } from '@/lib/goals/progress';
import { useGoalProgressWrite } from '@/lib/goals/progress-queries';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';

const TEXTAREA =
  'min-h-20 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger md:text-sm';

export interface GoalDisplay {
  locale: Locale;
  calendar: CalendarSystem;
  today: string;
  /** The goal's unit (`null` = none). */
  unit: string | null;
  /** Whether the goal has a target amount (milestone amounts only make sense then). */
  measurable: boolean;
  readOnly: boolean;
  /** Formats an amount with the goal's unit. */
  amountOf: (value: number) => string;
}

/**
 * The milestones of a goal (backlog P4-02, ADR-0041): an ordered list the user ticks off, moves
 * up and down (the whole order is sent, like habits), edits and deletes; add opens a dialog. Every
 * control is at least 44 px; reordering uses vertical arrows, which do not flip in RTL.
 */
export function GoalMilestones({
  goalId,
  progress,
  display,
}: {
  goalId: string;
  progress: GoalProgress;
  display: GoalDisplay;
}) {
  const t = useTranslations('goals.milestones');
  const errorMessage = useErrorMessage();
  const write = useGoalProgressWrite(goalId);
  const milestones = progress.milestones;
  const ids = milestones.map((m) => m.id);
  const full = milestones.length >= GOAL_MILESTONE_MAX;

  const run = async (
    work: Parameters<typeof write.mutateAsync>[0],
    success: string | null,
  ): Promise<boolean> => {
    try {
      await write.mutateAsync(work);
      if (success) toast({ title: success, variant: 'success' });
      return true;
    } catch (error) {
      toast({ title: errorMessage(error), variant: 'error' });
      return false;
    }
  };

  return (
    <div className="flex flex-col gap-3" data-goal-milestones="">
      {milestones.length === 0 ? (
        <p className="text-sm text-text-secondary" data-milestones-empty="">
          {t('empty')}
        </p>
      ) : (
        <ol className="flex flex-col gap-2" aria-label={t('listLabel')}>
          {milestones.map((milestone, index) => (
            <MilestoneItem
              key={milestone.id}
              milestone={milestone}
              display={display}
              busy={write.isPending}
              first={index === 0}
              last={index === milestones.length - 1}
              onToggle={(done) =>
                run(
                  {
                    action: 'updateMilestone',
                    milestoneId: milestone.id,
                    body: { done, expectedVersion: progress.goalVersion },
                  },
                  null,
                )
              }
              onMove={(delta) =>
                void run(
                  {
                    action: 'reorderMilestones',
                    milestoneIds: moved(ids, index, delta),
                    expectedVersion: progress.goalVersion,
                  },
                  null,
                )
              }
              onDelete={() =>
                run(
                  {
                    action: 'deleteMilestone',
                    milestoneId: milestone.id,
                    expectedVersion: progress.goalVersion,
                  },
                  t('deleted'),
                )
              }
              editDialog={
                <MilestoneDialog
                  goalId={goalId}
                  goalVersion={progress.goalVersion}
                  milestone={milestone}
                  display={display}
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-11"
                      aria-label={t('edit', { title: milestone.title })}
                      data-milestone-edit=""
                    >
                      <PencilIcon aria-hidden="true" />
                    </Button>
                  }
                />
              }
            />
          ))}
        </ol>
      )}
      {display.readOnly ? null : (
        <div className="flex flex-col gap-1">
          <MilestoneDialog
            goalId={goalId}
            goalVersion={progress.goalVersion}
            milestone={null}
            display={display}
            trigger={
              <Button
                variant="outline"
                className="min-h-11 self-start"
                disabled={full}
                data-milestone-add=""
              >
                <PlusIcon aria-hidden="true" />
                {t('add')}
              </Button>
            }
          />
          {full ? (
            <p className="text-xs text-text-secondary">{t('limit', { max: GOAL_MILESTONE_MAX })}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}

function MilestoneItem({
  milestone,
  display,
  busy,
  first,
  last,
  onToggle,
  onMove,
  onDelete,
  editDialog,
}: {
  milestone: GoalMilestone;
  display: GoalDisplay;
  busy: boolean;
  first: boolean;
  last: boolean;
  onToggle: (done: boolean) => Promise<boolean>;
  onMove: (delta: -1 | 1) => void;
  onDelete: () => Promise<boolean>;
  editDialog: ReactNode;
}) {
  const t = useTranslations('goals.milestones');
  const [confirm, setConfirm] = useState(false);
  // The box follows the click at once; the server's answer (or a failure) then settles it.
  const [optimistic, setOptimistic] = useState<boolean | null>(null);
  const checkId = useId();
  const done = optimistic ?? milestone.done;
  const dateOf = (date: string) => longDate(date, display.locale, display.calendar);
  return (
    <li
      className="flex flex-wrap items-start gap-1 rounded-md border border-border p-1"
      data-milestone={milestone.id}
      data-done={done ? 'true' : 'false'}
    >
      <span className="relative flex size-11 shrink-0 items-center justify-center">
        <input
          id={checkId}
          type="checkbox"
          className="peer absolute inset-0 size-11 cursor-pointer appearance-none rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 disabled:cursor-default"
          checked={done}
          disabled={display.readOnly || busy}
          aria-label={t('done', { title: milestone.title })}
          onChange={(event) => {
            setOptimistic(event.target.checked);
            void onToggle(event.target.checked).finally(() => setOptimistic(null));
          }}
          data-milestone-toggle=""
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
            done ? 'text-text-secondary line-through' : 'text-text-primary',
          )}
          dir="auto"
        >
          {milestone.title}
        </span>
        {milestone.description ? (
          <span className="text-xs whitespace-pre-line text-text-secondary" dir="auto">
            {milestone.description}
          </span>
        ) : null}
        <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-secondary">
          {milestone.targetDate ? (
            <span data-milestone-due="">{t('due', { due: dateOf(milestone.targetDate) })}</span>
          ) : null}
          {milestone.targetAmount !== null ? (
            <span dir="auto">
              {t('targetAmount', { amount: display.amountOf(milestone.targetAmount) })}
              {milestone.amountReached ? ` · ${t('amountReached')}` : ''}
            </span>
          ) : null}
        </span>
      </div>
      {display.readOnly ? null : (
        <div className="flex shrink-0 justify-end max-sm:w-full" data-milestone-actions="">
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            disabled={first || busy}
            aria-label={t('moveUp', { title: milestone.title })}
            onClick={() => onMove(-1)}
            data-milestone-up=""
          >
            <ArrowUpIcon aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            disabled={last || busy}
            aria-label={t('moveDown', { title: milestone.title })}
            onClick={() => onMove(1)}
            data-milestone-down=""
          >
            <ArrowDownIcon aria-hidden="true" />
          </Button>
          {editDialog}
          <Dialog open={confirm} onOpenChange={setConfirm}>
            <DialogTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-11 text-danger"
                aria-label={t('delete', { title: milestone.title })}
                data-milestone-delete=""
              >
                <Trash2Icon aria-hidden="true" />
              </Button>
            </DialogTrigger>
            {confirm ? (
              <DialogContent closeLabel={t('cancel')}>
                <DialogHeader>
                  <DialogTitle>{t('deleteTitle')}</DialogTitle>
                  <DialogDescription>
                    {t('deleteDescription', { title: milestone.title })}
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <DialogClose asChild>
                    <Button variant="outline" className="min-h-11">
                      {t('cancel')}
                    </Button>
                  </DialogClose>
                  <Button
                    variant="danger"
                    className="min-h-11"
                    data-milestone-delete-confirm=""
                    onClick={() => {
                      setConfirm(false);
                      void onDelete();
                    }}
                  >
                    {t('confirmDelete')}
                  </Button>
                </DialogFooter>
              </DialogContent>
            ) : null}
          </Dialog>
        </div>
      )}
    </li>
  );
}

/** Create (`milestone` null) or edit dialog; opened by its trigger so focus returns to it. */
function MilestoneDialog({
  goalId,
  goalVersion,
  milestone,
  display,
  trigger,
}: {
  goalId: string;
  goalVersion: number;
  milestone: GoalMilestone | null;
  display: GoalDisplay;
  trigger: ReactNode;
}) {
  const t = useTranslations('goals.milestones');
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      {open ? (
        <DialogContent closeLabel={t('cancel')} data-milestone-dialog="">
          <DialogHeader>
            <DialogTitle>{milestone ? t('form.editTitle') : t('form.createTitle')}</DialogTitle>
            <DialogDescription>{t('form.description')}</DialogDescription>
          </DialogHeader>
          <MilestoneForm
            goalId={goalId}
            goalVersion={goalVersion}
            milestone={milestone}
            display={display}
            onDone={() => setOpen(false)}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

type FieldErrors = Partial<Record<'title' | 'details' | 'targetDate' | 'targetAmount', true>>;

function MilestoneForm({
  goalId,
  goalVersion,
  milestone,
  display,
  onDone,
}: {
  goalId: string;
  goalVersion: number;
  milestone: GoalMilestone | null;
  display: GoalDisplay;
  onDone: () => void;
}) {
  const t = useTranslations('goals.milestones');
  const errorMessage = useErrorMessage();
  const id = useId();
  const write = useGoalProgressWrite(goalId);
  const [title, setTitle] = useState(milestone?.title ?? '');
  const [details, setDetails] = useState(milestone?.description ?? '');
  const [targetDate, setTargetDate] = useState(milestone?.targetDate ?? '');
  const [targetAmount, setTargetAmount] = useState(
    milestone?.targetAmount === null || milestone === null ? '' : String(milestone.targetAmount),
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const showAmount = display.measurable || (milestone?.targetAmount ?? null) !== null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next: FieldErrors = {};
    const parsedTitle = goalMilestoneTitleSchema.safeParse(title);
    if (!parsedTitle.success) next.title = true;
    const parsedDetails = goalMilestoneDescriptionSchema.safeParse(details);
    if (!parsedDetails.success) next.details = true;
    if (targetDate && !goalDateSchema.safeParse(targetDate).success) next.targetDate = true;
    const amount = targetAmount.trim() === '' ? null : parseMilestoneAmount(targetAmount);
    if (targetAmount.trim() !== '' && amount === null) next.targetAmount = true;
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFormError(null);
    const body = {
      title,
      description: details.trim() === '' ? null : details,
      targetDate: targetDate || null,
      targetAmount: showAmount ? amount : (milestone?.targetAmount ?? null),
      expectedVersion: goalVersion,
    };
    try {
      await write.mutateAsync(
        milestone
          ? { action: 'updateMilestone', milestoneId: milestone.id, body }
          : { action: 'addMilestone', body },
      );
      toast({ title: t('saved'), variant: 'success' });
      onDone();
    } catch (error) {
      setFormError(errorMessage(error));
    }
  };

  const field = (name: keyof FieldErrors) =>
    errors[name]
      ? {
          'aria-invalid': true as const,
          'aria-describedby': `${id}-${name}-error`,
        }
      : {};
  const errorText = (name: keyof FieldErrors) =>
    errors[name] ? (
      <p id={`${id}-${name}-error`} data-slot="field-error" className="text-sm text-danger">
        {t(`form.errors.${name}`)}
      </p>
    ) : null;

  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>{t('form.title')}</Label>
        <Input
          id={`${id}-title`}
          dir="auto"
          className="min-h-11"
          value={title}
          maxLength={GOAL_PROGRESS_LIMITS.milestoneTitleMaxLength + 50}
          onChange={(e) => setTitle(e.target.value)}
          data-milestone-title=""
          {...field('title')}
        />
        {errorText('title')}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-details`}>{t('form.details')}</Label>
        <textarea
          id={`${id}-details`}
          dir="auto"
          className={TEXTAREA}
          value={details}
          onChange={(e) => setDetails(e.target.value)}
          {...field('details')}
        />
        <p className="text-xs text-text-secondary">{t('form.detailsHint')}</p>
        {errorText('details')}
      </div>
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-date`}>{t('form.targetDate')}</Label>
          <Input
            id={`${id}-date`}
            type="date"
            dir="ltr"
            className="min-h-11 w-auto"
            value={targetDate}
            onChange={(e) => setTargetDate(e.target.value)}
            data-milestone-date=""
            {...field('targetDate')}
          />
          <p className="text-xs text-text-secondary">
            {targetDate && goalDateSchema.safeParse(targetDate).success
              ? longDate(targetDate, display.locale, display.calendar)
              : t('form.targetDateHint')}
          </p>
          {errorText('targetDate')}
        </div>
        {showAmount ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-amount`}>{t('form.targetAmount')}</Label>
            <Input
              id={`${id}-amount`}
              inputMode="decimal"
              dir="ltr"
              className="min-h-11 w-40"
              value={targetAmount}
              onChange={(e) => setTargetAmount(e.target.value)}
              data-milestone-amount=""
              {...field('targetAmount')}
            />
            <p className="text-xs text-text-secondary">
              {t('form.targetAmountHint', { unit: display.unit ?? '—' })}
            </p>
            {errorText('targetAmount')}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" className="min-h-11">
            {t('cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          className="min-h-11"
          disabled={write.isPending}
          data-milestone-save=""
        >
          {write.isPending ? t('form.saving') : milestone ? t('form.save') : t('form.create')}
        </Button>
      </DialogFooter>
    </form>
  );
}
