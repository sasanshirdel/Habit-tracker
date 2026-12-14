import { Controller, Get, Inject } from '@nestjs/common';
import type { AiProvider } from '@habit/ai';
import type { AiStatusResponse, AiUsageResponse } from '@habit/shared-types';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiDoc, ApiTag } from '../../openapi/index.js';
import { AiGateway } from './ai-gateway.js';
import { AI_PROVIDER } from './ai.providers.js';
import { aiStatusSchema, aiUsageSchema } from './ai.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

/**
 * AI status (backlog P7-01, ADR-0061) under `/api/v1/ai`. No `@Public`: the global `AuthGuard`
 * requires a session. The answer is built field by field from the provider — never from the
 * config object — so no key, model hint or setting can leak into it.
 */
@ApiTag('AI', 'Whether AI features are available on this deployment.')
@RequiresModule('ai_coach')
@Controller('ai')
export class AiController {
  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly gateway: AiGateway,
  ) {}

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
  async status(): Promise<AiStatusResponse> {
    // P10-09 (ADR-0096): `enabled` is false too while an admin has switched the provider off.
    return { enabled: await this.gateway.available(), provider: this.ai.name };
  }

  @ApiDoc({
    operationId: 'getAiUsage',
    summary: 'Your AI usage and limits',
    description:
      'Requests and tokens you used today and this month against your limits, in your time zone ' +
      'and calendar (Gregorian or Solar Hijri month), with when each period resets and the ' +
      'per-minute request rate (ADR-0062). Over a limit, AI calls answer 429 `AI_QUOTA_EXCEEDED` ' +
      '(or `AI_RATE_LIMITED`) with `Retry-After`. No cost or price is returned. Signed in only; ' +
      'rate-limit class `default`.',
    responses: { 200: { description: 'Your AI usage.', schema: aiUsageSchema } },
  })
  @Get('usage')
  usage(@CurrentUser() user: RequestPrincipal): Promise<AiUsageResponse> {
    return this.gateway.usage(user.userId);
  }
}
