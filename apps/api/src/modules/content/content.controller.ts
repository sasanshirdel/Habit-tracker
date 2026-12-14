import { Controller, Get, Header, Query } from '@nestjs/common';
import type { HelpContentResponse } from '@habit/shared-types';
import { helpContentQuerySchema, type HelpContentQuery } from '@habit/shared-validation';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { helpResponse } from './content-snapshot.js';
import { helpContentResponseSchema } from './content.schemas.js';
import { ContentService } from './content.service.js';

/**
 * `GET /api/v1/help?locale=en|fa` (backlog P10-10 part 1, ADR-0097): the published help articles
 * and FAQ items in one language. Signed in only (no `@Public`; ROADMAP decision #87 asks whether
 * help should be public), rate-limit class `default`. Only `published` versions; never a draft, an
 * archived version or an admin identity. `Cache-Control: private, no-cache` so a browser always
 * revalidates and sees a publish at once; the server-side cache is invalidated on publish.
 */
@ApiTag('Help', 'Help articles and frequently asked questions.')
@Controller('help')
export class ContentController {
  constructor(private readonly content: ContentService) {}

  @ApiDoc({
    operationId: 'getHelpContent',
    summary: 'Help articles and FAQ',
    description:
      'The published help articles, then the FAQ items, in `locale` (default `en`), ordered for ' +
      'display. Bodies use the strict text format (plain text, `- ` lists, `**bold**`) and are ' +
      'never HTML. Signed in only. Rate-limit class `default`.',
    responses: {
      200: { description: 'The published help content.', schema: helpContentResponseSchema },
      400: { description: 'Malformed input.', schema: validationFailedErrorSchema },
    },
  })
  @Header('Cache-Control', 'private, no-cache')
  @Get()
  async help(
    @Query(new ZodValidationPipe(helpContentQuerySchema)) query: HelpContentQuery,
  ): Promise<HelpContentResponse> {
    return helpResponse(await this.content.published(), query.locale);
  }
}
