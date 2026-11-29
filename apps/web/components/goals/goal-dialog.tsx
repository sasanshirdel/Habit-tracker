'use client';

import {
  GOAL_PRIORITIES,
  GOAL_STATUSES,
  GOAL_TYPES,
  type Goal,
  type HabitCategory,
} from '@habit/shared-types';
import type { GoalCreateRequest } from '@habit/shared-validation';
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
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type ReactNode } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useErrorMessage } from '@/lib/api/error-messages';
import { applyServerFieldErrors } from '@/lib/forms/server-errors';
import {
  defaultGoalFormValues,
  GOAL_FORM_FIELDS,
  goalChanges,
  goalFormResolver,
  goalFormValuesOf,
  type GoalFormValues,
} from '@/lib/goals/goal-form';
import { useCreateGoal, useUpdateGoal } from '@/lib/goals/queries';
import { longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';

export type GoalDialogState = { mode: 'create' } | { mode: 'edit'; goal: Goal } | null;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXTAREA =
  'min-h-16 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger md:text-sm';

/**
 * Create / edit a goal (backlog P4-01, ADR-0039): title, type (with a name for custom types),
 * description, success criteria, target amount and unit, start and target dates (shown in the
 * user's calendar), priority, status and category. Validated with the shared `goalCreateSchema`;
 * API field errors land on their fields. Editing sends only the changed fields with the version
 * last seen. Full screen below `md`; every control ≥ 44 px there.
 */
export function GoalDialog({
  state,
  onClose,
  today,
  calendar,
  categories,
}: {
  state: GoalDialogState;
  onClose: () => void;
  today: string;
  calendar: CalendarSystem;
  categories: readonly HabitCategory[];
}) {
  const t = useTranslations('goals.form');
  const goal = state?.mode === 'edit' ? state.goal : null;
  return (
    <Dialog open={state !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      {state ? (
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl max-md:inset-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:max-w-none! max-md:translate-y-0 max-md:content-start max-md:rounded-none max-md:border-0 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_input]:h-11 max-md:[&_select]:h-11 max-md:pt-[calc(1.5rem+env(safe-area-inset-top))] max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))] motion-reduce:animate-none"
          data-goal-dialog=""
        >
          <DialogHeader>
            <DialogTitle>{goal ? t('editTitle') : t('createTitle')}</DialogTitle>
            <DialogDescription>
              {goal ? t('editDescription') : t('createDescription')}
            </DialogDescription>
          </DialogHeader>
          <GoalForm
            key={goal?.id ?? 'new'}
            goal={goal}
            today={today}
            calendar={calendar}
            categories={categories}
            onDone={onClose}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function GoalForm({
  goal,
  today,
  calendar,
  categories,
  onDone,
}: {
  goal: Goal | null;
  today: string;
  calendar: CalendarSystem;
  categories: readonly HabitCategory[];
  onDone: () => void;
}) {
  const t = useTranslations('goals');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const create = useCreateGoal();
  const update = useUpdateGoal();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    control,
    setError,
    setFocus,
    formState: { errors, isSubmitting },
  } = useForm<GoalFormValues, unknown, GoalCreateRequest>({
    resolver: goalFormResolver,
    defaultValues: goal ? goalFormValuesOf(goal) : defaultGoalFormValues(today),
    mode: 'onSubmit',
    reValidateMode: 'onChange',
  });
  const type = useWatch({ control, name: 'type' });
  const startDate = useWatch({ control, name: 'startDate' });
  const targetDate = useWatch({ control, name: 'targetDate' });

  const fieldError = (field: keyof GoalFormValues): string | undefined =>
    errors[field] ? t(`form.errors.${field}` as 'form.errors.title') : undefined;
  const dateHint = (value: string, fallback?: string) =>
    value && DATE.test(value) ? longDate(value, locale, calendar) : fallback;

  const onSubmit = handleSubmit(async (body) => {
    setFormError(null);
    try {
      if (!goal) {
        await create.mutateAsync(body);
        toast({ title: t('toast.created', { goal: body.title }), variant: 'success' });
      } else {
        const changes = goalChanges(goal, body);
        if (Object.keys(changes).length > 0) {
          await update.mutateAsync({
            id: goal.id,
            body: { ...changes, expectedVersion: goal.version },
          });
        }
        toast({ title: t('toast.saved', { goal: body.title }), variant: 'success' });
      }
      onDone();
    } catch (error) {
      if (applyServerFieldErrors(error, { setError, setFocus }, [...GOAL_FORM_FIELDS])) return;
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

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('form.type')} error={fieldError('type')} name="type">
          {(props) => (
            <NativeSelect {...props} {...register('type')}>
              {GOAL_TYPES.map((value) => (
                <option key={value} value={value}>
                  {t(`types.${value}`)}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        {type === 'custom' ? (
          <Field
            label={t('form.customType')}
            hint={t('form.customTypeHint')}
            error={fieldError('customType')}
            name="customType"
          >
            {(props) => <Input {...props} dir="auto" {...register('customType')} />}
          </Field>
        ) : null}
      </div>

      <Field
        label={t('form.description')}
        hint={t('form.descriptionHint')}
        error={fieldError('description')}
        name="description"
      >
        {(props) => (
          <textarea
            {...props}
            dir="auto"
            rows={2}
            className={TEXTAREA}
            {...register('description')}
          />
        )}
      </Field>

      <Field
        label={t('form.successCriteria')}
        hint={t('form.successCriteriaHint')}
        error={fieldError('successCriteria')}
        name="successCriteria"
      >
        {(props) => (
          <textarea
            {...props}
            dir="auto"
            rows={2}
            className={TEXTAREA}
            {...register('successCriteria')}
          />
        )}
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('form.targetValue')}
          hint={t('form.targetValueHint')}
          error={fieldError('targetValue')}
          name="targetValue"
        >
          {(props) => (
            <Input
              {...props}
              dir="ltr"
              className="text-start"
              inputMode="decimal"
              {...register('targetValue')}
            />
          )}
        </Field>
        <Field
          label={t('form.targetUnit')}
          hint={t('form.targetUnitHint')}
          error={fieldError('targetUnit')}
          name="targetUnit"
        >
          {(props) => <Input {...props} dir="auto" {...register('targetUnit')} />}
        </Field>
      </div>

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
          label={t('form.targetDate')}
          hint={dateHint(targetDate, t('form.targetDateHint'))}
          error={fieldError('targetDate')}
          name="targetDate"
        >
          {(props) => (
            <Input
              {...props}
              type="date"
              dir="ltr"
              className="text-start"
              {...register('targetDate')}
            />
          )}
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label={t('form.priority')} error={fieldError('priority')} name="priority">
          {(props) => (
            <NativeSelect {...props} {...register('priority')}>
              {GOAL_PRIORITIES.map((value) => (
                <option key={value} value={value}>
                  {t(`priorities.${value}`)}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t('form.status')} error={fieldError('status')} name="status">
          {(props) => (
            <NativeSelect {...props} {...register('status')}>
              {GOAL_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {t(`statuses.${value}`)}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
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
      </div>

      <p className="text-sm text-text-secondary">{t('privateHint')}</p>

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
          {isSubmitting ? t('form.saving') : goal ? t('form.save') : t('form.create')}
        </Button>
      </DialogFooter>
    </form>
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
