'use client';

import { HABIT_TYPE_VALUES, type HabitCategory, type HabitWeekRow } from '@habit/shared-types';
import {
  HABIT_COLOR_TOKENS,
  HABIT_LIMITS,
  ISO_WEEKDAYS,
  habitTemplateCategoryOf,
  type HabitTemplate,
  unitAllowedFor,
  type HabitCreateRequest,
  type HabitScheduleChangeInput,
  type HabitUpdateInput,
} from '@habit/shared-validation';
import {
  Alert,
  Button,
  cn,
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
import { PlusIcon, Trash2Icon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import type { CalendarSystem } from '@habit/localization';
import { useErrorMessage } from '@/lib/api/error-messages';
import { DEFAULT_GOAL_FILTERS, useGoals } from '@/lib/goals/queries';
import { applyServerFieldErrors } from '@/lib/forms/server-errors';
import { colorClassesOf, longDate } from '@/lib/habits/format';
import {
  comparisonFor,
  defaultHabitFormValues,
  HABIT_FORM_BODY_PATHS,
  HABIT_FORM_FIELDS,
  habitFormResolver,
  habitFormValuesOf,
  type HabitFormValues,
} from '@/lib/habits/habit-form';
import { TEMPLATE_CATEGORY, templateFormValues } from '@/lib/habits/templates';
import { HABIT_ICON_TOKENS, HABIT_ICONS } from '@/lib/habits/icons';
import {
  useChangeSchedule,
  useCreateCategory,
  useCreateFromTemplates,
  useCreateHabit,
  useUpdateHabit,
} from '@/lib/habits/queries';
import type { Locale } from '@/lib/i18n/config';

const NEW_CATEGORY = '__new__';

export type HabitDialogState =
  | { mode: 'create' }
  | { mode: 'edit'; row: HabitWeekRow }
  /** P3-10: customise a library template before adding it (ADR-0038). */
  | { mode: 'template'; template: HabitTemplate }
  | null;

/**
 * The form resolver in template mode: "file under the template's category" is not a category id
 * yet (the batch add creates it by name), so it validates as "no category".
 */
const templateFormResolver: typeof habitFormResolver = (values, context, options) =>
  habitFormResolver(
    values.categoryId === TEMPLATE_CATEGORY ? { ...values, categoryId: '' } : values,
    context,
    options,
  );

/** Same rules as stored (comparing the parts a schedule change sends). */
function sameRules(a: Pick<HabitCreateRequest, 'schedule' | 'target' | 'graceDays'>, b: typeof a) {
  return (
    JSON.stringify([a.schedule, a.target, a.graceDays]) ===
    JSON.stringify([b.schedule, b.target, b.graceDays])
  );
}

/**
 * Create / edit a habit (backlog P3-07, ADR-0035): name, type (fixed after creation), target and
 * unit, schedule (daily, chosen weekdays, every N days, N times per week or month), start date,
 * category (created inline), the goal it contributes to (P4-03), colour (16-token palette), icon and grace days. Validated with the
 * shared `habitCreateSchema`; API field errors land on their fields. Editing sends the metadata
 * (`PATCH /habits/{id}`) and, when the rules changed, a schedule change from today (ADR-0030), each
 * with the habit version last seen.
 */
export function HabitDialog({
  state,
  onClose,
  today,
  calendar,
  categories,
}: {
  state: HabitDialogState;
  onClose: () => void;
  today: string;
  calendar: CalendarSystem;
  categories: readonly HabitCategory[];
}) {
  const t = useTranslations('habits.form');
  const editing = state?.mode === 'edit' ? state.row : null;
  const template = state?.mode === 'template' ? state.template : null;
  return (
    <Dialog open={state !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      {state ? (
        <DialogContent
          closeLabel={t('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl max-md:inset-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:max-w-none! max-md:translate-y-0 max-md:content-start max-md:rounded-none max-md:border-0 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_input:not([type=radio]):not([type=checkbox])]:h-11 max-md:[&_select]:h-11 max-md:pt-[calc(1.5rem+env(safe-area-inset-top))] max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))] motion-reduce:animate-none"
          data-habit-dialog=""
        >
          <DialogHeader>
            <DialogTitle>
              {editing ? t('editTitle') : template ? t('templateTitle') : t('createTitle')}
            </DialogTitle>
            <DialogDescription>
              {editing
                ? t('editDescription')
                : template
                  ? t('templateDescription')
                  : t('createDescription')}
            </DialogDescription>
          </DialogHeader>
          <HabitForm
            key={editing?.habit.id ?? template?.id ?? 'new'}
            row={editing}
            template={template}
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

function HabitForm({
  row,
  template,
  today,
  calendar,
  categories,
  onDone,
}: {
  row: HabitWeekRow | null;
  template: HabitTemplate | null;
  today: string;
  calendar: CalendarSystem;
  categories: readonly HabitCategory[];
  onDone: () => void;
}) {
  const t = useTranslations('habits');
  const locale = useLocale() as Locale;
  const errorMessage = useErrorMessage();
  const create = useCreateHabit();
  const update = useUpdateHabit();
  const changeSchedule = useChangeSchedule();
  const createCategory = useCreateCategory();
  const createFromTemplates = useCreateFromTemplates();
  // P4-03: the goal select offers the user's active goals (archived ones take no new links).
  const goals = useGoals(DEFAULT_GOAL_FILTERS);
  const [formError, setFormError] = useState<string | null>(null);
  const [newCategory, setNewCategory] = useState('');
  const initial = row
    ? habitFormValuesOf(row)
    : template
      ? templateFormValues(template, locale, today, categories)
      : defaultHabitFormValues(today);
  const templateCategoryName = template ? habitTemplateCategoryOf(template).name[locale] : null;
  const {
    register,
    handleSubmit,
    getValues,
    control,
    setValue,
    setError,
    setFocus,
    formState: { errors, isSubmitting },
  } = useForm<HabitFormValues, unknown, HabitCreateRequest>({
    resolver: template ? templateFormResolver : habitFormResolver,
    defaultValues: initial,
    mode: 'onSubmit',
    reValidateMode: 'onChange',
  });
  const type = useWatch({ control, name: 'type' });
  const scheduleKind = useWatch({ control, name: 'scheduleKind' });
  const categoryId = useWatch({ control, name: 'categoryId' });
  const startsOn = useWatch({ control, name: 'startsOn' });
  const color = useWatch({ control, name: 'color' });
  const reminderTimes = useWatch({ control, name: 'reminderTimes' });
  const comparison = comparisonFor(type);
  const unitRule = unitAllowedFor(type);

  useEffect(() => {
    // Frequency habits always use "N times per period"; the others never do (ADR-0028).
    if (type === 'frequency') setValue('scheduleKind', 'times_per_period');
    else if (scheduleKind === 'times_per_period') setValue('scheduleKind', 'daily');
  }, [type, scheduleKind, setValue]);

  const fieldError = (field: keyof HabitFormValues): string | undefined => {
    const error = errors[field];
    if (!error) return undefined;
    return t(`form.errors.${field}` as 'form.errors.name');
  };

  const onSubmit = handleSubmit(async (body) => {
    setFormError(null);
    try {
      if (template) {
        // P3-10: one atomic, idempotent request that also files it under the category by name.
        await createFromTemplates.mutateAsync([
          {
            habit: { ...body, preferredTime: template.preferredTime },
            categoryName:
              getValues('categoryId') === TEMPLATE_CATEGORY ? templateCategoryName : null,
            templateId: template.id,
          },
        ]);
        toast({ title: t('toast.created', { habit: body.name }), variant: 'success' });
        onDone();
        return;
      }
      if (!row) {
        await create.mutateAsync(body);
        toast({ title: t('toast.created', { habit: body.name }), variant: 'success' });
        onDone();
        return;
      }
      const { habit } = row;
      let version = habit.version;
      const changes: HabitUpdateInput = {};
      if (body.name !== habit.name) changes.name = body.name;
      if (body.description !== habit.description) changes.description = body.description;
      if (unitRule !== 'none' && body.unit !== habit.unit) changes.unit = body.unit;
      if (body.categoryId !== habit.categoryId) changes.categoryId = body.categoryId;
      if (body.goalId !== habit.goalId) changes.goalId = body.goalId;
      if (body.icon !== habit.icon) changes.icon = body.icon;
      if (body.color !== habit.color) changes.color = body.color;
      if (body.startsOn && body.startsOn !== habit.startsOn) changes.startsOn = body.startsOn;
      const reminderTimes = body.reminderTimes ?? [];
      if (reminderTimes.join(',') !== habit.reminderTimes.join(',')) {
        changes.reminderTimes = reminderTimes;
      }
      if (Object.keys(changes).length > 0) {
        const detail = await update.mutateAsync({
          id: habit.id,
          body: { ...changes, expectedVersion: version },
        });
        version = detail.habit.version;
      }
      const current = row.versions.find((v) => v.id === row.currentVersionId);
      if (
        current &&
        !sameRules(body, {
          schedule: current.schedule,
          target: current.target,
          graceDays: current.graceDays,
        })
      ) {
        const change: HabitScheduleChangeInput = {
          schedule: body.schedule,
          target: body.target,
          graceDays: body.graceDays,
          expectedHabitVersion: version,
        };
        await changeSchedule.mutateAsync({ id: habit.id, body: change });
      }
      toast({ title: t('toast.saved', { habit: body.name }), variant: 'success' });
      onDone();
    } catch (error) {
      if (
        applyServerFieldErrors(
          error,
          { setError, setFocus },
          [...HABIT_FORM_FIELDS],
          HABIT_FORM_BODY_PATHS,
        )
      ) {
        return;
      }
      setFormError(errorMessage(error));
    }
  });

  const addCategory = async () => {
    const name = newCategory.trim();
    if (!name) return;
    try {
      const category = await createCategory.mutateAsync({
        name,
        color: (HABIT_COLOR_TOKENS as readonly string[]).includes(color)
          ? (color as HabitCreateRequest['color'])
          : null,
      });
      setValue('categoryId', category.id, { shouldDirty: true });
      setNewCategory('');
    } catch (error) {
      setFormError(errorMessage(error));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(event) => (isSubmitting ? event.preventDefault() : void onSubmit(event))}
      aria-busy={isSubmitting}
      className="flex flex-col gap-5"
    >
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      {errors.root ? <Alert tone="danger">{t('form.errors.root')}</Alert> : null}

      <Field label={t('form.name')} error={fieldError('name')} name="name">
        {(props) => <Input {...props} autoComplete="off" {...register('name')} />}
      </Field>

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
            className="min-h-16 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger md:text-sm"
            {...register('description')}
          />
        )}
      </Field>

      <Field
        label={t('form.type')}
        hint={row ? t('form.typeFixed') : t(`form.typeHints.${type}`)}
        error={fieldError('type')}
        name="type"
      >
        {(props) => (
          <NativeSelect {...props} disabled={row !== null} {...register('type')}>
            {HABIT_TYPE_VALUES.map((value) => (
              <option key={value} value={value}>
                {t(`types.${value}`)}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>

      {comparison !== null ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={type === 'duration' ? t('form.targetDuration') : t('form.target')}
            hint={type === 'duration' ? t('form.targetDurationHint') : undefined}
            error={fieldError('targetValue')}
            name="targetValue"
          >
            {(props) =>
              comparison === 'either' ? (
                <div className="flex gap-2">
                  <NativeSelect
                    aria-label={t('form.comparison')}
                    className="w-auto"
                    {...register('comparison')}
                  >
                    <option value="at_least">{t('form.atLeast')}</option>
                    <option value="at_most">{t('form.atMost')}</option>
                  </NativeSelect>
                  <Input
                    {...props}
                    dir="ltr"
                    className="text-start"
                    inputMode="decimal"
                    {...register('targetValue')}
                  />
                </div>
              ) : (
                <Input
                  {...props}
                  dir="ltr"
                  className="text-start"
                  inputMode={type === 'duration' ? 'text' : 'decimal'}
                  placeholder={type === 'duration' ? 'h:mm' : undefined}
                  {...register('targetValue')}
                />
              )
            }
          </Field>
          {unitRule !== 'none' ? (
            <Field
              label={unitRule === 'required' ? t('form.unit') : t('form.unitOptional')}
              hint={t('form.unitHint')}
              error={fieldError('unit')}
              name="unit"
            >
              {(props) => <Input {...props} {...register('unit')} />}
            </Field>
          ) : null}
        </div>
      ) : null}

      <Field label={t('form.schedule')} error={fieldError('scheduleKind')} name="scheduleKind">
        {(props) => (
          <NativeSelect {...props} disabled={type === 'frequency'} {...register('scheduleKind')}>
            {type === 'frequency' ? (
              <option value="times_per_period">{t('form.scheduleKinds.times_per_period')}</option>
            ) : (
              <>
                <option value="daily">{t('form.scheduleKinds.daily')}</option>
                <option value="weekdays">{t('form.scheduleKinds.weekdays')}</option>
                <option value="interval">{t('form.scheduleKinds.interval')}</option>
                {scheduleKind === 'monthly_days' ? (
                  <option value="monthly_days">{t('form.scheduleKinds.monthly_days')}</option>
                ) : null}
              </>
            )}
          </NativeSelect>
        )}
      </Field>

      {scheduleKind === 'weekdays' && type !== 'frequency' ? (
        <fieldset className="flex flex-col gap-2" data-field="weekdays">
          <legend className="mb-2 text-sm font-medium text-text-primary">
            {t('form.weekdays')}
          </legend>
          <div className="flex flex-wrap gap-2">
            {ISO_WEEKDAYS.map((day) => (
              <label
                key={day}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-border-strong px-3 py-2 text-sm max-md:min-h-11 has-[:checked]:border-accent has-[:checked]:bg-accent/15 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-accent/50"
              >
                <input
                  type="checkbox"
                  value={String(day)}
                  className="accent-accent"
                  {...register('weekdays')}
                />
                {t(`form.isoWeekdays.${day}` as 'form.isoWeekdays.1')}
              </label>
            ))}
          </div>
          {fieldError('weekdays') ? (
            <p className="text-sm text-danger" data-slot="field-error">
              {fieldError('weekdays')}
            </p>
          ) : null}
        </fieldset>
      ) : null}

      {scheduleKind === 'interval' && type !== 'frequency' ? (
        <Field
          label={t('form.intervalDays')}
          error={fieldError('intervalDays')}
          name="intervalDays"
        >
          {(props) => (
            <Input
              {...props}
              dir="ltr"
              className="text-start"
              inputMode="numeric"
              {...register('intervalDays')}
            />
          )}
        </Field>
      ) : null}

      {type === 'frequency' ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={t('form.timesPerPeriod')}
            error={fieldError('timesPerPeriod')}
            name="timesPerPeriod"
          >
            {(props) => (
              <Input
                {...props}
                dir="ltr"
                className="text-start"
                inputMode="numeric"
                {...register('timesPerPeriod')}
              />
            )}
          </Field>
          <Field label={t('form.period')} name="period">
            {(props) => (
              <NativeSelect {...props} {...register('period')}>
                <option value="week">{t('form.periods.week')}</option>
                <option value="month">{t('form.periods.month')}</option>
              </NativeSelect>
            )}
          </Field>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('form.startsOn')}
          hint={
            startsOn && /^\d{4}-\d{2}-\d{2}$/.test(startsOn)
              ? longDate(startsOn, locale, calendar)
              : undefined
          }
          error={fieldError('startsOn')}
          name="startsOn"
        >
          {(props) => (
            <Input
              {...props}
              type="date"
              dir="ltr"
              className="text-start"
              {...register('startsOn')}
            />
          )}
        </Field>
        <Field
          label={t('form.graceDays')}
          hint={t('form.graceDaysHint')}
          error={fieldError('graceDays')}
          name="graceDays"
        >
          {(props) => (
            <Input
              {...props}
              dir="ltr"
              className="text-start"
              inputMode="numeric"
              {...register('graceDays')}
            />
          )}
        </Field>
      </div>

      <HabitRemindersField
        times={reminderTimes}
        error={fieldError('reminderTimes')}
        onChange={(next) =>
          setValue('reminderTimes', next, { shouldDirty: true, shouldValidate: false })
        }
      />

      <Field label={t('form.category')} error={fieldError('categoryId')} name="categoryId">
        {(props) => (
          <NativeSelect {...props} {...register('categoryId')}>
            <option value="">{t('form.noCategory')}</option>
            {initial.categoryId === TEMPLATE_CATEGORY && templateCategoryName ? (
              <option value={TEMPLATE_CATEGORY}>
                {t('templates.newCategoryOption', { category: templateCategoryName })}
              </option>
            ) : null}
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
            <option value={NEW_CATEGORY}>{t('form.newCategory')}</option>
          </NativeSelect>
        )}
      </Field>
      {categoryId === NEW_CATEGORY ? (
        <div className="flex items-end gap-2">
          <div className="flex flex-1 flex-col gap-2">
            <Label htmlFor="habit-new-category">{t('form.newCategoryName')}</Label>
            <Input
              id="habit-new-category"
              value={newCategory}
              maxLength={50}
              onChange={(event) => setNewCategory(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void addCategory();
                }
              }}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => void addCategory()}
            disabled={createCategory.isPending}
          >
            {t('form.addCategory')}
          </Button>
        </div>
      ) : null}

      <Field
        label={t('form.goal')}
        hint={t('form.goalHint')}
        error={fieldError('goalId')}
        name="goalId"
      >
        {(props) => (
          <NativeSelect {...props} {...register('goalId')} data-habit-goal-select="">
            <option value="">{t('form.noGoal')}</option>
            {initial.goalId ? (
              // The linked goal keeps one stable option, so the selection survives the goal list
              // loading; an archived or deleted goal is not in the active list.
              <option key={initial.goalId} value={initial.goalId}>
                {goals.data?.data.find((g) => g.id === initial.goalId)?.title ??
                  (goals.isPending ? t('form.goalCurrent') : t('form.goalUnavailable'))}
              </option>
            ) : null}
            {(goals.data?.data ?? [])
              .filter((goal) => goal.id !== initial.goalId)
              .map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.title}
                </option>
              ))}
          </NativeSelect>
        )}
      </Field>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-medium text-text-primary">{t('form.color')}</legend>
        <div className="flex flex-wrap gap-2">
          {HABIT_COLOR_TOKENS.map((token) => (
            <label key={token} className="relative inline-flex cursor-pointer">
              <input type="radio" value={token} className="peer sr-only" {...register('color')} />
              <span
                aria-hidden="true"
                className={cn(
                  'size-8 rounded-full border-2 border-transparent ring-offset-2 max-md:size-11 ring-offset-surface-elevated peer-checked:ring-2 peer-checked:ring-text-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-accent',
                  colorClassesOf(token).bg,
                )}
              />
              <span className="sr-only">{t(`colors.${token}`)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-medium text-text-primary">{t('form.icon')}</legend>
        <div className="flex flex-wrap gap-2">
          {HABIT_ICON_TOKENS.map((token) => {
            const Icon = HABIT_ICONS[token];
            return (
              <label key={token} className="relative inline-flex cursor-pointer">
                <input type="radio" value={token} className="peer sr-only" {...register('icon')} />
                <span
                  aria-hidden="true"
                  className="inline-flex size-10 items-center justify-center rounded-md border border-border-strong text-text-secondary max-md:size-11 peer-checked:border-accent peer-checked:bg-accent/15 peer-checked:text-text-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-accent/50"
                >
                  <Icon className="size-5" />
                </span>
                <span className="sr-only">{t(`icons.${token}`)}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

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
          {isSubmitting ? t('form.saving') : row ? t('form.save') : t('form.create')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Times offered when a reminder is added, first unused one wins. */
const SUGGESTED_REMINDER_TIMES = ['09:00', '13:00', '20:00', '07:00'];

/**
 * Reminder times of a habit (P8-07, ADR-0073): up to {@link HABIT_LIMITS.reminderTimesMax} local
 * times in the profile time zone; sent on due days not yet checked in.
 */
function HabitRemindersField({
  times,
  onChange,
  error,
}: {
  times: string[];
  onChange: (times: string[]) => void;
  error: string | undefined;
}) {
  const t = useTranslations('habits.form');
  const id = useId();
  const max = HABIT_LIMITS.reminderTimesMax;
  return (
    <section
      className="flex flex-col gap-2"
      data-field="reminderTimes"
      aria-labelledby={`${id}-title`}
    >
      <h3 id={`${id}-title`} className="text-sm font-medium text-text-primary">
        {t('reminders')}
      </h3>
      <p className="text-sm text-text-secondary">{t('remindersHint', { count: max })}</p>
      {times.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('remindersEmpty')}</p>
      ) : (
        <ol className="flex flex-wrap gap-3">
          {times.map((time, index) => (
            <li key={index} className="flex items-end gap-1" data-reminder-time={index}>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-${index}`}>{t('reminderTime', { step: index + 1 })}</Label>
                <Input
                  id={`${id}-${index}`}
                  type="time"
                  dir="ltr"
                  className="min-h-11 w-32 text-start"
                  value={time}
                  aria-invalid={error ? true : undefined}
                  onChange={(event) =>
                    onChange(
                      times.map((v, i) => (i === index ? event.target.value.slice(0, 5) : v)),
                    )
                  }
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-11"
                aria-label={t('reminderRemove', { step: index + 1 })}
                onClick={() => onChange(times.filter((_, i) => i !== index))}
              >
                <Trash2Icon aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {error ? (
        <p className="text-sm text-danger" role="alert" data-slot="field-error">
          {error}
        </p>
      ) : null}
      {times.length < max ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          data-reminder-time-add=""
          onClick={() =>
            onChange([
              ...times,
              SUGGESTED_REMINDER_TIMES.find((s) => !times.includes(s)) ?? '09:00',
            ])
          }
        >
          <PlusIcon aria-hidden="true" />
          {t('reminderAdd')}
        </Button>
      ) : (
        <p className="text-sm text-text-secondary">{t('remindersMax', { count: max })}</p>
      )}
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
  hint?: string;
  error?: string;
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
