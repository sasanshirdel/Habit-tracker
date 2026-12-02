# @habit/ai

Server-only, provider-agnostic AI layer (backlog P7-01, ADR-0061). **No vendor SDK and no network
code:** the only providers are `fake` (deterministic, in-process — the default in development,
tests and CI) and `none` (AI off — the production default). Adding a real provider needs the
owner's decision and a privacy review (ROADMAP #51).

Only `@habit/api` and `@habit/worker` may depend on this package (architecture rule `serverOnly`);
the web app can never import it. Consumed through `dist/` — run `pnpm build:packages` first.

```ts
import { aiEnvSchema, createAiProviderFromConfig, defineTool, resolveAiConfig } from '@habit/ai';
import { z } from 'zod';

const config = resolveAiConfig({ ...aiEnvSchema.parse(process.env), NODE_ENV: 'development' });
const ai = createAiProviderFromConfig(config, { logger }); // fake / none, chosen by AI_PROVIDER

const plan = await ai.structured(messages, z.strictObject({ title: z.string() }), {
  schemaName: 'plan',
  purpose: 'coach.plan',
});
const suggest = defineTool({
  name: 'suggest_habit',
  description: '…',
  args: z.object({ name: z.string() }),
});
const { toolCalls } = await ai.chat(messages, { tools: [suggest] }); // validated, typed
```

- `AiProvider`: `chat`, `structured` (Zod-validated), tool calls (Zod-validated); results carry
  provider, model, finish reason, token usage, latency and attempts.
- Typed `AiError` codes: `AI_TIMEOUT`, `AI_RATE_LIMITED`, `AI_UNAVAILABLE`, `AI_INVALID_OUTPUT`,
  `AI_PROVIDER_ERROR`, `AI_CONTENT_BLOCKED`, `AI_ABORTED`.
- Policy: per-attempt `AbortSignal` timeout, retries of transient errors with exponential backoff
  and jitter (injectable clock and random), optional single repair of invalid JSON, circuit
  breaker, metadata-only logging.
- `AiSecret` keeps `AI_API_KEY` out of every serialisation; `renderPrompt` substitutes `{{name}}`
  placeholders literally (no evaluation).
- `src/contract.test.ts` is the adapter contract suite every adapter must pass.
