import { z } from 'zod';
import { CAPTURE_LIMITS } from '@habit/shared-types';
import {
  captureConvertSchema,
  captureCreateSchema,
  captureExpectedVersionQuerySchema,
  captureListQuerySchema,
  captureUpdateSchema,
  captureVersionBodySchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, pageInfoSchema } from '../../openapi/index.js';

/**
 * Schemas of the capture routes (backlog P5-04, ADR-0052). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `captures.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });

export const captureIdParamSchema = z.uuid().meta({ description: 'Id of one of your captures.' });
export const captureListParamsSchema = captureListQuerySchema;
export const captureExpectedVersionParamsSchema = captureExpectedVersionQuerySchema;

export const captureCreateBodySchema = captureCreateSchema.meta({
  description: `The captured text, 1..${CAPTURE_LIMITS.textMaxLength} characters after trimming (line breaks kept). It lands in the inbox.`,
});
export const captureUpdateBodySchema = captureUpdateSchema.meta({
  description:
    'New text for a capture in the inbox. `expectedVersion` is required (409 `VERSION_CONFLICT` with `details.currentVersion` when it changed).',
});
export const captureConvertBodySchema = captureConvertSchema.meta({
  description:
    '`kind` `task`: title = the first line (cut to 200 characters), notes = the rest; `overrides.dueDate` / `overrides.priority` optional. `kind` `journal`: body = the text, entry date = the local date (profile time zone) the capture was made on unless `overrides.entryDate`. `expectedVersion` optional.',
});
export const captureVersionBodyParamsSchema = captureVersionBodySchema.meta({
  description: '`expectedVersion` (optional): 409 `VERSION_CONFLICT` if the capture changed.',
});

export const captureSchema = component(
  z.strictObject({
    id: z.uuid(),
    text: z.string(),
    status: z.enum(['inbox', 'converted', 'discarded']),
    convertedKind: z
      .enum(['task', 'journal'])
      .nullable()
      .meta({ description: 'What it became (`converted` only).' }),
    convertedId: z
      .uuid()
      .nullable()
      .meta({ description: 'The task or journal entry id (it may since have been deleted).' }),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to change it conditionally.' }),
    createdAt: instant('Captured (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'Capture', description: 'One of your quick captures. Private: only you can read it.' },
);

export const captureListSchema = component(
  z.strictObject({
    data: z.array(captureSchema),
    page: pageInfoSchema,
    inboxCount: z.int().min(0).meta({ description: 'How many captures wait in the inbox.' }),
  }),
  { id: 'CaptureList', description: 'Your captures with the status asked for, newest first.' },
);

export const captureConversionSchema = component(
  z.strictObject({
    capture: captureSchema,
    kind: z.enum(['task', 'journal']),
    targetId: z.uuid().meta({ description: 'The new task or journal entry.' }),
    entryDate: z.iso
      .date()
      .nullable()
      .meta({ description: 'The journal entry’s local date (`journal` only).' }),
  }),
  { id: 'CaptureConversion', description: 'The converted capture and what it became.' },
);

export const captureNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'CaptureNotFoundError',
    description:
      '404 `NOT_FOUND`: the capture is not one of yours — missing and someone else’s look the same.',
  },
);

export const captureConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z
          .enum(['not_in_inbox', 'not_discarded', 'inbox_limit', 'operation_in_progress'])
          .optional(),
        status: z.enum(['inbox', 'converted', 'discarded']).optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'CaptureConflictError',
    description:
      '409: `VERSION_CONFLICT` (`details.currentVersion`), or `CONFLICT` with `details.reason` `not_in_inbox` / `not_discarded` (`details.status`) `inbox_limit` (`details.limit`) or `operation_in_progress` (a retry with the same operation id while the first still runs, P8-03).',
  },
);
