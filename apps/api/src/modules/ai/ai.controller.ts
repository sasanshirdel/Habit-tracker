import { Controller, Get, Inject } from '@nestjs/common';
import type { AiProvider } from '@habit/ai';
import type { AiStatusResponse } from '@habit/shared-types';
import { ApiDoc, ApiTag } from '../../openapi/index.js';
import { AI_PROVIDER } from './ai.providers.js';
import { aiStatusSchema } from './ai.schemas.js';

/**
 * AI status (backlog P7-01, ADR-0061) under `/api/v1/ai`. No `@Public`: the global `AuthGuard`
 * requires a session. The answer is built field by field from the provider — never from the
 * config object — so no key, model hint or setting can leak into it.
 */
@ApiTag('AI', 'Whether AI features are available on this deployment.')
@Controller('ai')
export class AiController {
  constructor(@Inject(AI_PROVIDER) private readonly ai: AiProvider) {}

  @ApiDoc({
    operationId: 'getAiStatus',
    summary: 'AI availability',
    description:
      'Whether AI features can run (`enabled`) and the configured provider id (`none` = AI off, ' +
      'the production default until a provider is chosen). No key or configuration detail is ' +
      'ever returned. Signed in only; rate-limit class `default`.',
    responses: { 200: { description: 'The AI status.', schema: aiStatusSchema } },
  })
  @Get('status')
  status(): AiStatusResponse {
    return { enabled: this.ai.enabled, provider: this.ai.name };
  }
}
