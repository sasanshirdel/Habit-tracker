import { describe, expect, it } from 'vitest';
import {
  HABIT_BATCH_MAX_ITEMS,
  HABIT_TEMPLATES,
  HABIT_TEMPLATE_CATEGORIES,
  HABIT_TEMPLATE_CATEGORY_IDS,
  HABIT_TEMPLATE_LOCALES,
  ONBOARDING_STARTER_MAX,
  ONBOARDING_STARTER_MIN,
  ONBOARDING_TIMES_OF_DAY,
  ONBOARDING_TIME_BUDGETS,
  habitBatchCreateSchema,
  habitTemplateCategorySchema,
  habitTemplateCreateInput,
  habitTemplateSchema,
  proposeStarterRoutine,
} from './habit-templates.js';
import { habitCreateSchema } from './habits.js';

const OP = '00000000-0000-4000-8000-000000000001';
const PERSIAN = /[\u0600-\u06FF]/;

describe('habit templates (P3-10, ADR-0038)', () => {
  it('has unique ids and every category has 3–6 templates', () => {
    const ids = HABIT_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const category of HABIT_TEMPLATE_CATEGORY_IDS) {
      const count = HABIT_TEMPLATES.filter((t) => t.category === category).length;
      expect(count, category).toBeGreaterThanOrEqual(3);
      expect(count, category).toBeLessThanOrEqual(6);
    }
    expect(HABIT_TEMPLATE_CATEGORIES.map((c) => c.id)).toEqual([...HABIT_TEMPLATE_CATEGORY_IDS]);
  });

  it.each(HABIT_TEMPLATES.map((t) => [t.id, t] as const))('%s is valid seed data', (_id, t) => {
    expect(habitTemplateSchema.parse(t)).toBeTruthy();
    expect(t.id.startsWith(`${t.category}.`)).toBe(true);
    expect(PERSIAN.test(t.text.fa.name)).toBe(true);
    expect(PERSIAN.test(t.text.fa.description)).toBe(true);
    expect(PERSIAN.test(t.text.en.name)).toBe(false);
    expect(t.text.en.unit === null).toBe(t.text.fa.unit === null);
  });

  it.each(HABIT_TEMPLATES.flatMap((t) => HABIT_TEMPLATE_LOCALES.map((l) => [t.id, l, t] as const)))(
    '%s (%s) parses against habitCreateSchema',
    (_id, locale, t) => {
      const parsed = habitCreateSchema.safeParse(habitTemplateCreateInput(t, locale));
      expect(parsed.error?.issues ?? []).toEqual([]);
    },
  );

  it('every category parses and has both names', () => {
    for (const c of HABIT_TEMPLATE_CATEGORIES) {
      expect(habitTemplateCategorySchema.parse(c)).toBeTruthy();
      expect(PERSIAN.test(c.name.fa)).toBe(true);
    }
  });

  it('seeds carry no personal data (no emails, phone numbers, urls or digits-only names)', () => {
    const all = JSON.stringify(HABIT_TEMPLATES);
    expect(all).not.toMatch(/@|https?:|www\.|\+?\d{7,}/);
  });

  it('overrides the preferred time when asked', () => {
    const t = HABIT_TEMPLATES[0]!;
    expect(habitTemplateCreateInput(t, 'en', { preferredTime: '07:00' }).preferredTime).toBe(
      '07:00',
    );
    expect(habitTemplateCreateInput(t, 'fa', { preferredTime: null }).preferredTime).toBeNull();
  });
});

describe('proposeStarterRoutine', () => {
  it.each(
    ONBOARDING_TIME_BUDGETS.flatMap((budget) =>
      ONBOARDING_TIMES_OF_DAY.flatMap((timeOfDay) =>
        HABIT_TEMPLATE_CATEGORY_IDS.map((c) => [budget, timeOfDay, c] as const),
      ),
    ),
  )('%s / %s / %s gives 3–5 distinct habits', (budget, timeOfDay, focus) => {
    const routine = proposeStarterRoutine({ focus: [focus], budget, timeOfDay });
    expect(routine.length).toBeGreaterThanOrEqual(ONBOARDING_STARTER_MIN);
    expect(routine.length).toBeLessThanOrEqual(ONBOARDING_STARTER_MAX);
    expect(new Set(routine.map((r) => r.template.id)).size).toBe(routine.length);
  });

  it('covers every chosen area round-robin and respects the effort cap', () => {
    const routine = proposeStarterRoutine({
      focus: ['fitness', 'learning', 'finance'],
      budget: 'moderate',
      timeOfDay: 'morning',
    });
    expect(routine.map((r) => r.template.category).slice(0, 3)).toEqual([
      'fitness',
      'learning',
      'finance',
    ]);
    expect(routine.every((r) => r.template.effort <= 2)).toBe(true);
    expect(routine).toHaveLength(4);
  });

  it('keeps a template’s own time and applies the answer to the rest', () => {
    const routine = proposeStarterRoutine({
      focus: ['health'],
      budget: 'light',
      timeOfDay: 'evening',
    });
    const bedtime = routine.find((r) => r.template.id === 'health.sleep-by-11');
    expect(bedtime?.preferredTime).toBe('23:00');
    expect(routine.find((r) => r.template.id === 'health.drink-water')?.preferredTime).toBe(
      '20:30',
    );
  });

  it('falls back to health and mindfulness without a focus', () => {
    const routine = proposeStarterRoutine({ focus: [], budget: 'light', timeOfDay: 'anytime' });
    expect(routine.map((r) => r.template.category)).toContain('mindfulness');
  });
});

describe('habitBatchCreateSchema', () => {
  const habit = habitTemplateCreateInput(HABIT_TEMPLATES[0]!, 'en');

  it('accepts a batch and defaults categoryName/templateId', () => {
    const parsed = habitBatchCreateSchema.parse({ operationId: OP, items: [{ habit }] });
    expect(parsed.items[0]).toMatchObject({ categoryName: null, templateId: null });
  });

  it('rejects empty, oversized, conflicting and malformed batches', () => {
    expect(habitBatchCreateSchema.safeParse({ operationId: OP, items: [] }).success).toBe(false);
    const many = Array.from({ length: HABIT_BATCH_MAX_ITEMS + 1 }, () => ({ habit }));
    expect(habitBatchCreateSchema.safeParse({ operationId: OP, items: many }).success).toBe(false);
    expect(
      habitBatchCreateSchema.safeParse({
        operationId: OP,
        items: [{ habit: { ...habit, categoryId: OP }, categoryName: 'Health' }],
      }).success,
    ).toBe(false);
    expect(habitBatchCreateSchema.safeParse({ operationId: 'x', items: [{ habit }] }).success).toBe(
      false,
    );
    expect(
      habitBatchCreateSchema.safeParse({ operationId: OP, items: [{ habit, extra: 1 }] }).success,
    ).toBe(false);
  });
});
