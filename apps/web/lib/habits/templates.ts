import type { HabitCategory } from '@habit/shared-types';
import {
  HABIT_TEMPLATES,
  habitTemplateCategoryOf,
  type HabitTemplate,
  type HabitTemplateCategoryId,
} from '@habit/shared-validation';
import type { Locale } from '@/lib/i18n/config';
import { durationInputText } from './format';
import { defaultHabitFormValues, type HabitFormValues } from './habit-form';

/**
 * Web helpers of the template library and onboarding (backlog P3-10, ADR-0038). The library is
 * the versioned static data of `@habit/shared-validation` (the same module `GET /habit-templates`
 * serves), bundled so it shows instantly and offline.
 */

/** Category filter value meaning "every category". */
export const ALL_TEMPLATE_CATEGORIES = 'all';
export type TemplateCategoryFilter = HabitTemplateCategoryId | typeof ALL_TEMPLATE_CATEGORIES;

/** Form value of the category select that files the habit under the template's category name. */
export const TEMPLATE_CATEGORY = '__template__';

/** Lower-cased, Persian ي/ك folded to ی/ک, ZWNJ removed: search ignores those differences. */
export function searchKey(text: string): string {
  return text
    .toLocaleLowerCase()
    .replace(/\u064A/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/\u200C/g, '');
}

/** Templates of a category (or all) whose name or description contains the query. */
export function filterTemplates(
  locale: Locale,
  category: TemplateCategoryFilter,
  query: string,
): HabitTemplate[] {
  const needle = searchKey(query.trim());
  return HABIT_TEMPLATES.filter((t) => {
    if (category !== ALL_TEMPLATE_CATEGORIES && t.category !== category) return false;
    if (!needle) return true;
    const copy = t.text[locale];
    return searchKey(`${copy.name} ${copy.description}`).includes(needle);
  });
}

/** The user's category with the template category's name (case-insensitive), if any. */
export function matchingCategory(
  template: HabitTemplate,
  locale: Locale,
  categories: readonly HabitCategory[],
): HabitCategory | undefined {
  const name = habitTemplateCategoryOf(template).name[locale].toLocaleLowerCase();
  return categories.find((c) => c.name.toLocaleLowerCase() === name);
}

/** The habit form prefilled from a template: every field stays editable before adding. */
export function templateFormValues(
  template: HabitTemplate,
  locale: Locale,
  today: string,
  categories: readonly HabitCategory[],
): HabitFormValues {
  const copy = template.text[locale];
  const values = defaultHabitFormValues(today);
  values.name = copy.name;
  values.description = copy.description;
  values.type = template.type;
  values.unit = copy.unit ?? '';
  values.color = template.color;
  values.icon = template.icon;
  values.graceDays = String(template.graceDays);
  values.categoryId = matchingCategory(template, locale, categories)?.id ?? TEMPLATE_CATEGORY;
  if (template.target) {
    values.comparison = template.target.comparison;
    values.targetValue =
      template.type === 'duration'
        ? durationInputText(template.target.value)
        : String(template.target.value);
  }
  const rule = template.schedule;
  values.scheduleKind = rule.kind;
  switch (rule.kind) {
    case 'weekdays':
      values.weekdays = rule.daysOfWeek.map(String);
      break;
    case 'interval':
      values.intervalDays = String(rule.intervalDays);
      break;
    case 'times_per_period':
      values.timesPerPeriod = String(rule.timesPerPeriod);
      values.period = rule.period;
      break;
    case 'monthly_days':
      values.daysOfMonth = rule.daysOfMonth;
      break;
  }
  return values;
}

// ── Onboarding state (ADR-0038: no server field; offered only while the user has no habits) ──

const ONBOARDING_KEY = 'habit:onboarding';

/** True once the user skipped or finished onboarding on this device. */
export function onboardingDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(ONBOARDING_KEY) !== null;
  } catch {
    return false;
  }
}

export function dismissOnboarding(outcome: 'skipped' | 'completed'): void {
  try {
    globalThis.localStorage?.setItem(ONBOARDING_KEY, outcome);
  } catch {
    // Storage unavailable (private mode): onboarding simply shows again while there are no habits.
  }
}
