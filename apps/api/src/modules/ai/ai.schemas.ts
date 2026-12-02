import { z } from 'zod';
import { component } from '../../openapi/index.js';

/** Response schema of `GET /ai/status` (mirrors `AiStatusResponse` in `@habit/shared-types`). */
export const aiStatusSchema = component(
  z.strictObject({
    enabled: z.boolean().meta({ description: 'False when AI is off (`none` provider).' }),
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .meta({ description: 'Configured provider id (`none`, `fake`).' }),
  }),
  { id: 'AiStatus', description: 'Whether AI features are available. Never contains a key.' },
);
