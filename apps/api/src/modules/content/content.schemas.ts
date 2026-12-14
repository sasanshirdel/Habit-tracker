import { CONTENT_KINDS } from '@habit/shared-types';
import { z } from 'zod';
import { component } from '../../openapi/schema-registry.js';

/**
 * Response schema of `GET /api/v1/help` (backlog P10-10 part 1, ADR-0097), published in the
 * OpenAPI document. Mirrors `HelpContentResponse` from `@habit/shared-types`.
 */
export const helpContentResponseSchema = component(
  z.strictObject({
    locale: z.enum(['en', 'fa']),
    items: z.array(
      z.strictObject({
        kind: z.enum(CONTENT_KINDS),
        slug: z.string().max(64),
        title: z.string().max(160),
        body: z.string().max(5000).meta({
          description:
            'Strict text format: plain text, paragraphs separated by a blank line, `- ` list items, `**bold**`. Never HTML; render as text.',
        }),
        version: z.int().min(1),
        publishedAt: z.iso.datetime(),
      }),
    ),
  }),
  {
    id: 'HelpContentResponse',
    description: 'The published help articles and FAQ items in one language.',
  },
);
