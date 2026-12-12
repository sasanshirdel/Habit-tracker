import { SYSTEM_MODULE_KEYS, type SystemModuleKey } from '@habit/shared-types';
import { z } from 'zod';
import { component } from '../../openapi/schema-registry.js';

/**
 * Response schema of `GET /api/v1/system/status` (backlog P10-12, ADR-0091), published in the
 * OpenAPI document. Mirrors `SystemStatusResponse` from `@habit/shared-types` (unit test).
 */

const messageSchema = z.strictObject({
  en: z.string().max(500).nullable(),
  fa: z.string().max(500).nullable(),
});

export const systemStatusResponseSchema = component(
  z.strictObject({
    maintenance: z.strictObject({
      active: z.boolean(),
      message: messageSchema
        .nullable()
        .meta({ description: 'Optional notice per language; set only while active.' }),
      retryAfterSeconds: z.int().min(60).max(86_400).nullable(),
      since: z.iso.datetime().nullable().meta({ description: 'When maintenance started (UTC).' }),
    }),
    modules: z
      .strictObject(
        Object.fromEntries(SYSTEM_MODULE_KEYS.map((key) => [key, z.boolean()])) as Record<
          SystemModuleKey,
          z.ZodBoolean
        >,
      )
      .meta({
        description:
          'Every module → available now. Core modules (habits, check_ins, reminders, account) are always true.',
      }),
  }),
  {
    id: 'SystemStatusResponse',
    description: 'Which modules are available and whether the service is in maintenance.',
  },
);
