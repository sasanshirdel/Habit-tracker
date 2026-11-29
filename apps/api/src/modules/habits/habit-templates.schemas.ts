import { z } from 'zod';
import { HABIT_TYPE_VALUES } from '@habit/shared-types';
import {
  HABIT_BATCH_MAX_ITEMS,
  HABIT_COLOR_TOKENS,
  HABIT_TEMPLATES_VERSION,
  HABIT_TEMPLATE_CATEGORY_IDS,
  habitBatchCreateSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';
import { scheduleRuleSchema, targetSchema } from './habits.schemas.js';

// Response shapes mirror `habitTemplateSchema` / `habitTemplateCategorySchema` of
// `@habit/shared-validation` without their transforms (asserted in habit-templates.test.ts).
const textSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  unit: z.string().nullable(),
});
const bilingual = <S extends z.ZodType>(schema: S) => z.strictObject({ en: schema, fa: schema });

const habitTemplateSchema = z.strictObject({
  id: z.string().meta({ description: 'Stable id, `<category>.<slug>`.' }),
  category: z.enum(HABIT_TEMPLATE_CATEGORY_IDS),
  effort: z.int().min(1).max(3),
  starter: z.boolean(),
  type: z.enum(HABIT_TYPE_VALUES),
  schedule: scheduleRuleSchema,
  target: targetSchema.nullable(),
  graceDays: z.int().min(0),
  icon: z.string(),
  color: z.enum(HABIT_COLOR_TOKENS),
  preferredTime: z.string().nullable().meta({ description: 'Suggested local time, `HH:MM`.' }),
  text: bilingual(textSchema),
});

const habitTemplateCategorySchema = z.strictObject({
  id: z.enum(HABIT_TEMPLATE_CATEGORY_IDS),
  icon: z.string(),
  color: z.enum(HABIT_COLOR_TOKENS),
  name: bilingual(z.string()),
});

/** Schemas of the template library routes (backlog P3-10, ADR-0038). */

export const habitTemplateComponent = component(habitTemplateSchema, {
  id: 'HabitTemplate',
  description:
    'One template: the rules of `POST /habits` (type, schedule, target, grace days, colour, ' +
    'icon, suggested time) and its copy in English and Persian (`text.en`, `text.fa`; `unit` ' +
    'only for types that have one). `effort`: 1 ≈ under 5 minutes a day, 2 ≈ 5–20, 3 more. ' +
    '`starter`: proposed by the onboarding routine.',
});

export const habitTemplateCategoryComponent = component(habitTemplateCategorySchema, {
  id: 'HabitTemplateCategory',
  description: 'A template category with its display name in both languages.',
});

export const habitTemplateLibrarySchema = component(
  z.strictObject({
    version: z.literal(HABIT_TEMPLATES_VERSION).meta({
      description: 'Version of the static library; changes when a template changes.',
    }),
    categories: z.array(habitTemplateCategoryComponent),
    templates: z.array(habitTemplateComponent),
  }),
  {
    id: 'HabitTemplateLibrary',
    description: 'Every template category and template, in display order.',
  },
);

export const habitBatchCreateBodySchema = habitBatchCreateSchema.meta({
  description:
    `1..${HABIT_BATCH_MAX_ITEMS} habits to add at once, all or none. Each \`habit\` is a ` +
    '`POST /habits` body (customised as the user wants); `categoryName` files it under your ' +
    'category of that name (case-insensitive), created if you have none — or give ' +
    '`habit.categoryId` instead. `templateId` is provenance only. `operationId`: a UUID made ' +
    'once per user action; a retry with the same body answers the first result (`replayed`).',
});

export const habitBatchOutcomeSchema = component(
  z.strictObject({
    habitIds: z.array(z.uuid()).meta({ description: 'The habits added, in request order.' }),
    categoriesCreated: z.int().min(0),
    replayed: z.boolean().meta({
      description: '`true` when this `operationId` had already been accepted (nothing written).',
    }),
  }),
  { id: 'HabitBatchOutcome', description: 'What a batch added.' },
);

export const habitBatchConflictErrorSchema = component(
  errorEnvelopeWith(z.literal('IDEMPOTENCY_KEY_REUSED'), z.unknown().optional()),
  {
    id: 'HabitBatchConflictError',
    description: '409 `IDEMPOTENCY_KEY_REUSED`: this `operationId` was used for a different batch.',
  },
);
