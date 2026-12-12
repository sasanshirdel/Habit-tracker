import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  RECOMMENDATION_LIMITS,
  type Recommendation,
  type RecommendationList,
  type RecommendationSyncResult,
} from '@habit/shared-types';
import type {
  RecommendationListQuery,
  RecommendationTransitionRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toRecommendationApiError } from './recommendations-api.errors.js';
import {
  recommendationConflictErrorSchema,
  recommendationIdParamSchema,
  recommendationListParamsSchema,
  recommendationListSchema,
  recommendationNotFoundErrorSchema,
  recommendationSchema,
  recommendationSyncSchema,
  recommendationTransitionBodySchema,
} from './recommendations.schemas.js';
import { RecommendationService } from './recommendations.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s recommendation answers 404 exactly like a missing one.';

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toRecommendationApiError(error);
  }
}

/**
 * Recommendations API (backlog P6-04, ADR-0058) under `/api/v1/recommendations`. No `@Public`,
 * so the global `AuthGuard` requires a session and, for writes, the CSRF token; every query is
 * owner-scoped. The list never writes; `POST /recommendations/sync` turns current insights into
 * recommendations.
 */
@ApiTag('Recommendations', 'The lifecycle of your insights: accept, set aside, experiment.')
@RequiresModule('recommendations')
@Controller('recommendations')
export class RecommendationsController {
  constructor(private readonly recommendations: RecommendationService) {}

  @ApiDoc({
    operationId: 'listRecommendations',
    summary: 'Your recommendations',
    description:
      '`status`: one or more states, comma-separated (default `presented`). Newest first; ' +
      `\`limit\` 1..${RECOMMENDATION_LIMITS.listMax} (default ${RECOMMENDATION_LIMITS.listDefault}), \`cursor\` from \`page.nextCursor\`. ` +
      `\`counts\` covers every state. Never writes. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of recommendations.', schema: recommendationListSchema },
      400: { description: 'Malformed input.', schema: validationFailedErrorSchema },
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(recommendationListParamsSchema)) query: RecommendationListQuery,
  ): Promise<RecommendationList> {
    return mapped(() => this.recommendations.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'syncRecommendations',
    summary: 'Turn current insights into recommendations',
    description:
      'Detects your insights (as `GET /insights`) and records the new ones: at most ' +
      `${RECOMMENDATION_LIMITS.maxPresented} are \`presented\` at once, the others wait as \`detected\`. ` +
      'An insight whose key already has an open recommendation is skipped, and one you set aside ' +
      `or archived is skipped for ${RECOMMENDATION_LIMITS.cooldownDays} days. Queued insights no ` +
      'longer detected are archived. Idempotent and safe to call concurrently; at most ' +
      `${RECOMMENDATION_LIMITS.maxRows} rows per user. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'What changed.', schema: recommendationSyncSchema } },
  })
  @Post('sync')
  @HttpCode(HttpStatus.OK)
  sync(@CurrentUser() user: RequestPrincipal): Promise<RecommendationSyncResult> {
    return mapped(() => this.recommendations.sync(user.userId));
  }

  @ApiDoc({
    operationId: 'transitionRecommendation',
    summary: 'Move a recommendation to another state',
    description:
      'Allowed moves (yours): presented → accepted | rejected | archived, accepted → ' +
      'experimenting | archived, experimenting → evaluated | archived, detected / rejected / ' +
      'evaluated → archived. Anything else is 409 `CONFLICT` `invalid_transition` (or ' +
      '`actor_not_allowed` for a move only the sync makes) with `details.allowed`. ' +
      `${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The recommendation in its new state.', schema: recommendationSchema },
      400: { description: 'Malformed input.', schema: validationFailedErrorSchema },
      404: { description: 'Not one of yours.', schema: recommendationNotFoundErrorSchema },
      409: { description: 'Conflict.', schema: recommendationConflictErrorSchema },
    },
  })
  @Post(':recommendationId/transition')
  @HttpCode(HttpStatus.OK)
  transition(
    @CurrentUser() user: RequestPrincipal,
    @Param('recommendationId', new ZodValidationPipe(recommendationIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(recommendationTransitionBodySchema))
    body: RecommendationTransitionRequest,
  ): Promise<Recommendation> {
    return mapped(() => this.recommendations.transition(user.userId, id, body));
  }
}
