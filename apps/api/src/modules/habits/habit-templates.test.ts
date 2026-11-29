import {
  HABIT_TEMPLATES,
  HABIT_TEMPLATES_VERSION,
  HABIT_TEMPLATE_CATEGORIES,
} from '@habit/shared-validation';
import { describe, expect, it } from 'vitest';
import {
  HABIT_TEMPLATES_CACHE_CONTROL,
  HabitTemplatesController,
} from './habit-templates.controller.js';
import { batchRequestHash } from './habit-batch.service.js';
import { habitTemplateLibrarySchema } from './habit-templates.schemas.js';

describe('habit templates API (P3-10, ADR-0038)', () => {
  it('the library response matches its documented schema', () => {
    const controller = new HabitTemplatesController({} as never);
    const library = controller.library();
    expect(habitTemplateLibrarySchema.parse(library)).toEqual(library);
    expect(library).toEqual({
      version: HABIT_TEMPLATES_VERSION,
      categories: HABIT_TEMPLATE_CATEGORIES,
      templates: HABIT_TEMPLATES,
    });
    expect(HABIT_TEMPLATES_CACHE_CONTROL).toMatch(/^private, max-age=\d+$/);
  });

  it('hashes a request deterministically and per content', () => {
    const op = '00000000-0000-4000-8000-000000000001';
    const habit = {
      name: 'Read',
      description: null,
      type: 'binary' as const,
      unit: null,
      schedule: { kind: 'daily' as const },
      target: null,
      graceDays: 0,
      categoryId: null,
      icon: null,
      color: null,
      preferredTime: null,
      endsOn: null,
      goalId: null,
    };
    const a = batchRequestHash({
      operationId: op,
      items: [{ habit, categoryName: null, templateId: null }],
    });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(
      batchRequestHash({
        operationId: op,
        items: [{ habit, categoryName: null, templateId: null }],
      }),
    ).toBe(a);
    expect(
      batchRequestHash({
        operationId: op,
        items: [{ habit: { ...habit, name: 'Write' }, categoryName: null, templateId: null }],
      }),
    ).not.toBe(a);
  });
});
