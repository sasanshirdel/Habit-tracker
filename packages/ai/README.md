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

## Usage, quotas and cost (P7-02, ADR-0062)

`usage.ts` has the vocabulary and arithmetic the API's `AiGateway` enforces:

- `AI_FEATURES` (`coach_chat`, `goal_breakdown`, `weekly_plan`, `review_summary`) and
  `AI_USAGE_STATUSES`, the values the ledger `ai_usage_events` accepts.
- `AI_PRICE_TABLE` (micro-units per million tokens, per provider and model). `fake` is priced
  nominally so the cost path runs in tests; `none` is free. `priceFor` falls back to `*`, then to
  0 flagged as unknown. `costMicros` is exact integer arithmetic, rounded up.
- `aiUsageEnvShape` / `resolveAiUsagePolicy`: `AI_QUOTA_*`, `AI_RATE_LIMIT_PER_MINUTE`,
  `AI_RESERVE_TOKENS`, `AI_BUDGET_MONTHLY_MICROS` (0 = kill switch), `AI_COST_CURRENCY`,
  `AI_PRICE_*_MICROS_PER_MTOK`.

Features never call `AiProvider` directly. They inject `AiGateway` from the API `ai` module and
call `gateway.run({ userId, feature, prompt, estimatedTokens }, (ai) => ai.chat(…))`.

## Coach replies of the fake provider (P7-03, ADR-0063)

When a request carries `<user-data source="…">` blocks in a system message (the AI coach's
context), the `fake` adapter answers `fakeCoachReply(characters, sources)`: a fixed coaching
sentence naming only the source ids it received — never their content — so tests can assert
which sources the context held. Other requests keep the default reply.

## Tool triggers of the fake provider (P7-04, ADR-0064)

When a request offers tools, each line of the last user message that matches a fixed test phrase
becomes a call of an **offered** tool (`fakeToolCallsFor`): `create task: …` / `کار بساز: …`,
`create habit: …` / `عادت بساز: …`, `log habit <uuid> [YYYY-MM-DD]` / `ثبت عادت …`,
`plan focus <date> HH:MM-HH:MM <title>` / `برنامه تمرکز …`, `goal progress <uuid>` /
`پیشرفت هدف …`, `list today` / `کارهای امروز`. The answer text is then
`I prepared N step(s) for you to review.` Executing a call (with authorization and the user's
confirmation) is the API's job, never this package's.
