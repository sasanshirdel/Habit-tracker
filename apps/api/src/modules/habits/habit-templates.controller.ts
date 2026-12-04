import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  HABIT_TEMPLATES,
  HABIT_TEMPLATES_VERSION,
  HABIT_TEMPLATE_CATEGORIES,
  type HabitBatchCreateRequest,
  type HabitTemplate,
  type HabitTemplateCategory,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { entitlementForbiddenErrorSchema } from '../billing/index.js';
import { HabitBatchService, type HabitBatchOutcome } from './habit-batch.service.js';
import {
  habitBatchConflictErrorSchema,
  habitBatchCreateBodySchema,
  habitBatchOutcomeSchema,
  habitTemplateLibrarySchema,
} from './habit-templates.schemas.js';
import { habitOrCategoryNotFoundErrorSchema } from './habits.schemas.js';
import { toHabitsApiError } from './habits-api.errors.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user).';

/** The library is static seed data (no personal data), so the browser may keep it for an hour. */
export const HABIT_TEMPLATES_CACHE_CONTROL = 'private, max-age=3600';

export interface HabitTemplateLibrary {
  version: typeof HABIT_TEMPLATES_VERSION;
  categories: readonly HabitTemplateCategory[];
  templates: readonly HabitTemplate[];
}

/**
 * Habit template library (backlog P3-10, ADR-0038): `GET /api/v1/habit-templates` serves the
 * versioned, code-defined templates (both languages); `POST /api/v1/habits/from-templates` adds
 * customised templates — the library's "add" and the onboarding starter routine — atomically and
 * idempotently. No `@Public`: the global `AuthGuard` requires a session (and CSRF for the write).
 */
@ApiTag('Habit templates', 'Browse habit templates and add customised ones in one step.')
@Controller()
export class HabitTemplatesController {
  constructor(private readonly batches: HabitBatchService) {}

  @ApiDoc({
    operationId: 'listHabitTemplates',
    summary: 'The habit template library',
    description:
      'Every template category and template in display order, with English and Persian copy. ' +
      `Static data: cacheable for an hour (\`Cache-Control: ${HABIT_TEMPLATES_CACHE_CONTROL}\`). ` +
      PROTECTED_NOTE,
    responses: { 200: { description: 'The library.', schema: habitTemplateLibrarySchema } },
  })
  @Get('habit-templates')
  @Header('Cache-Control', HABIT_TEMPLATES_CACHE_CONTROL)
  library(): HabitTemplateLibrary {
    return {
      version: HABIT_TEMPLATES_VERSION,
      categories: HABIT_TEMPLATE_CATEGORIES,
      templates: HABIT_TEMPLATES,
    };
  }

  @ApiDoc({
    operationId: 'createHabitsFromTemplates',
    summary: 'Add several habits at once',
    description:
      'Adds 1..10 customised habits (from templates or the onboarding routine) at the end of ' +
      'your list in one transaction — all or none — filing each under a category by name ' +
      '(reused case-insensitively, else created). Idempotent by `operationId`. ' +
      PROTECTED_NOTE,
    responses: {
      201: { description: 'The habits were added (or had been).', schema: habitBatchOutcomeSchema },
      400: {
        description: 'Malformed body, or rules that do not fit a type.',
        schema: validationFailedErrorSchema,
      },
      403: {
        description: 'The habits would pass your plan limit (`ENTITLEMENT_LIMIT`), or CSRF.',
        schema: entitlementForbiddenErrorSchema,
      },
      404: {
        description: 'A `habit.categoryId` is not one of your categories.',
        schema: habitOrCategoryNotFoundErrorSchema,
      },
      409: { description: 'Operation id reused.', schema: habitBatchConflictErrorSchema },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post('habits/from-templates')
  async createFromTemplates(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(habitBatchCreateBodySchema)) body: HabitBatchCreateRequest,
  ): Promise<HabitBatchOutcome> {
    try {
      return await this.batches.createFromTemplates(user.userId, body);
    } catch (error) {
      throw toHabitsApiError(error);
    }
  }
}
