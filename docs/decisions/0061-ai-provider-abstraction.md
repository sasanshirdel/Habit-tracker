# ADR-0061: AI provider abstraction — a server-only `@habit/ai` package, `fake` / `none` providers until the owner chooses a vendor

- **Status:** Accepted (P7-01) — the provider choice itself is open (ROADMAP decision #51)
- **Date:** 2026-12-03

## Context

Backlog P7-01 (#63), PRD §3.8 "AI Provider Abstraction": do not couple the application to one AI
provider; support model and provider configuration, structured output, tool calling, retry
policies, timeouts, error handling and prompt versioning (`AIPromptVersion`, PRD §8); never expose
provider keys to clients. Token / cost tracking, usage limits and rate limiting are P7-02 (#64);
conversations, context retrieval and privacy controls are P7-03 onwards.

**The owner has not chosen an AI provider.** Choosing one decides where users' productivity data
is processed (a privacy and, for Iranian users, an availability and sanctions question), what it
costs and which capabilities exist. So this item builds the abstraction, the configuration and the
tests only. Like the voice seam of P5-06 (ADR-0054), nothing talks to an external service.

## Decision

### 1. A new server-only workspace package `@habit/ai`

`packages/ai` holds everything provider-agnostic and pure: types, errors, the call policy, tool and
structured-output validation, config parsing, the provider registry, the two built-in adapters and
prompt rendering. Its only dependency is `zod` (already in the workspace, same pinned version), so
**no new dependency** and no vendor SDK. It is a package rather than an API folder so the worker
(P7 jobs) and the API share one implementation, and so it can be fenced off from the browser:

- `rules.js` gets `@habit/ai: []` and `@habit/api → @habit/ai`;
- a new architecture rule **`serverOnly`** (`packages: ['@habit/ai']`, `importers: ['@habit/api',
'@habit/worker']`) is checked before the dependency graph, so even listing the edge in
  `allowedDependencies` by mistake cannot let `@habit/web`, `@habit/ui` or a shared package import
  it (violation `layer/server-only`; fixture tests for a web manifest entry, a web import and a
  shared package with a forged graph entry, plus a check over the real rules).

The API wraps it in a feature module `src/modules/ai` (Nest providers, prompt versions on Prisma,
`GET /ai/status`).

### 2. Two layers: adapter and provider

- **`AiAdapter`** — what one provider implements: `name`, `enabled`, `defaultModel`,
  `generate(request, { signal })` returning `{ text, toolCalls (raw JSON strings), finishReason,
usage, model }` or throwing a classified `AiError`. Requests carry messages (`system`, `user`,
  `assistant` with tool calls, `tool` results), optional tool specs (JSON Schema), `toolChoice`,
  an optional structured-output JSON Schema, `maxOutputTokens`, `temperature`.
- **`AiProvider`** — what the server uses, built by `createAiProvider(adapter, config, deps)`:
  - `chat(messages, { tools, toolChoice, … })` → `{ text, toolCalls, provider, model,
finishReason, usage { input, output, total tokens }, latencyMs, attempts }`;
  - `structured(messages, zodSchema, { schemaName, … })` → the same metadata plus `data`, parsed
    with the Zod schema (the schema is sent as JSON Schema via `z.toJSONSchema`);
  - tools are declared with `defineTool({ name, description, args: zodSchema })`; every returned
    call is validated — unknown tool, non-JSON or schema-invalid arguments → `AI_INVALID_OUTPUT` —
    and typed (`AiToolCallOf<tools>` is a union discriminated by name). Tools only _describe_
    calls; executing them with authorization and user confirmation is P7-05.

### 3. Errors and the call policy

Typed `AiError` codes: `AI_TIMEOUT`, `AI_RATE_LIMITED`, `AI_UNAVAILABLE`, `AI_INVALID_OUTPUT`,
`AI_PROVIDER_ERROR`, `AI_CONTENT_BLOCKED`, plus `AI_ABORTED` (the caller cancelled — kept apart
from a timeout so a cancelled request is never retried or reported as a provider fault). Messages
are fixed per code; `details` hold reasons, counts and issue paths only; `toJSON` is metadata only.
These are internal codes: no route returns them yet, so the API's `ApiErrorCode` list is
unchanged (P7-03 maps them when the first AI route exists).

- **Timeouts:** each attempt runs under `AbortSignal.any([caller, AbortSignal.timeout(ms)])`
  (`AI_TIMEOUT_MS`, default 30 s); the provider races the adapter against the signal, so an adapter
  that ignores it still cannot hang a request.
- **Retries:** only transient errors (`AI_TIMEOUT`, `AI_RATE_LIMITED`, adapter-marked retryable
  `AI_PROVIDER_ERROR` such as 5xx) are retried, at most `AI_MAX_RETRIES` (default 2) times;
  exponential backoff `min(8 s, 500 ms × 2^(n−1))` with equal jitter (half fixed, half random);
  a provider `retry-after` raises the wait, and one above 30 s fails the call instead of waiting.
  Never retried: `AI_UNAVAILABLE`, `AI_CONTENT_BLOCKED` (also a `content_filter` finish reason),
  `AI_INVALID_OUTPUT`, `AI_ABORTED`, and unclassified adapter exceptions (wrapped as a
  non-retryable `AI_PROVIDER_ERROR` whose original message is dropped, since it may quote the
  provider's response).
- **Invalid structured output:** `AI_INVALID_OUTPUT`; one "repair" request (the invalid answer
  plus a fixed instruction) only when `AI_REPAIR_INVALID_OUTPUT=true` (default false: it doubles
  cost, and P7-02 should account for it first).
- **Circuit breaker:** 5 consecutive transient failures open the circuit for 30 s (calls fail fast
  with `AI_UNAVAILABLE`, `reason: circuit_open`); then one trial request decides. Per process.
- Clock, sleep and randomness are injected (`AiClock`, `random`) so backoff, jitter and the breaker
  are tested deterministically; timeouts use real `AbortSignal`s with small values in tests.
- **Logging:** an `AiLogger` receives one `AiCallEvent` per request — provider, model, purpose
  label, attempt, outcome, error code, latency, token counts, backoff. The type has no field for
  prompt text, output, tool arguments or keys. The API logs them through the JSON logger (`debug`
  for success, `warn` for failures).

### 4. Providers and configuration

Validated server environment (`aiEnvShape`, spread into the API's `baseEnvSchema`, so the API and
the worker both validate it and refuse to start on a bad value — messages name the variable,
never the value):

| Variable                   | Default                                | Meaning                                   |
| -------------------------- | -------------------------------------- | ----------------------------------------- |
| `AI_PROVIDER`              | `none` in production, `fake` otherwise | `none` or `fake` (refused in production)  |
| `AI_MODEL`                 | provider default (`fake-1`)            | model id / alias                          |
| `AI_TIMEOUT_MS`            | `30000` (1 000–120 000)                | per-attempt timeout                       |
| `AI_MAX_RETRIES`           | `2` (0–5)                              | retries for transient errors              |
| `AI_REPAIR_INVALID_OUTPUT` | `false`                                | one repair request for invalid JSON       |
| `AI_API_KEY`               | unset                                  | provider key; unused by `none` and `fake` |

- **`none`** (production default): disabled; every call fails at once with a non-retryable
  `AI_UNAVAILABLE` (`reason: disabled`); the adapter itself also refuses, so nothing bypasses it.
- **`fake`** (development, test and CI default): deterministic and in-process. Plain chat answers
  a fixed sentence stating only the _length_ of the last user message (it never echoes content);
  structured output returns a deterministic sample built from the JSON Schema; usage is
  ⌈characters ÷ 4⌉. Tests script exact replies, tool calls, finish reasons, errors and hangs.
- **Registry:** `AI_ADAPTERS` maps a provider id to an adapter factory;
  `createAiProviderFromConfig(config)` is the only constructor the server uses, so swapping
  providers is a config change. Adding a real provider = one adapter + one id + one factory,
  behind the owner's decision. **No HTTP adapter skeleton is added**: an unused, untestable-for-real
  vendor shape would be guesswork about an API the owner has not picked; the contract suite (§7)
  is where its mocked HTTP tests will plug in.

### 5. Keys never reach clients

- `AI_API_KEY` is wrapped at validation time into `AiSecret` (value in an ECMAScript private
  field; `toJSON`, `toString` and `util.inspect` print `[redacted]`; `reveal()` is the only
  accessor, for the adapter building the outgoing request). The resolved `AiConfig` holds a
  `secrets: AiSecretSource` function, not the key, and serialises with `apiKey: "[redacted]"`. A
  secret manager can replace the env source later without touching adapters.
- The variable has no `NEXT_PUBLIC_` prefix and the web app cannot import `@habit/ai` (§1).
- `GET /ai/status` answers `{ enabled, provider }` only, built field by field from the provider.
- Tests: the key in `JSON.stringify`, `String`, template literals, `util.inspect` and validation
  errors (package and API env tests); in the status response and headers and in all API log lines
  during real calls (integration test with a sentinel key); in the **built web bundle** and pages
  (Playwright `ai-secrecy.spec.ts`: `build:e2e` builds with a sentinel `AI_API_KEY`, the API under
  test runs with it, and every file under `.next` is scanned).

### 6. Prompt versioning: database records, rendered by code

Additive migration `20261216090000_ai_prompt_versions`, table `ai_prompt_versions`: `key`
(CHECK `^[a-z][a-z0-9]*([._-][a-z0-9]+)*$`, ≤ 64), `version` (≥ 1, unique with key), `template`
(1–20 000 chars), `output_schema` (name of a Zod schema in code), `model_hint`, `notes` (≤ 500),
`active`, `created_at`. **Immutable** except `active` (trigger `ai_prompt_versions_no_edit`): a
change is a new version, so a stored call can always name the exact text it used. **At most one
active version per key** (partial unique index `ai_prompt_versions_one_active_per_key`).
`AiPromptService` (internal, no route): `createVersion` (next number under a per-key advisory lock,
optionally activating it), `activate` (rollback = activate an older version), `resolveActive`,
`listVersions`, `render(key, vars)` → `{ key, version, text, outputSchema, modelHint }`.

Rendering (`renderPrompt` in `@habit/ai`) is one literal substitution pass of `{{name}}`
placeholders: no expressions, helpers, nested paths or `eval`; values are never re-scanned; every
placeholder must be given and every given variable used. Typed `AiPromptError` codes:
`PROMPT_NOT_FOUND`, `PROMPT_KEY_INVALID`, `PROMPT_TEMPLATE_INVALID`, `PROMPT_VARIABLE_MISSING`,
`PROMPT_VARIABLE_UNKNOWN`.

**System data, not user data:** no `user_id`, no foreign key to `users`, never anything a user
wrote (user context will be passed as messages, not baked into templates). So the table has no
export decision; the privacy test now asserts that every table without `user_id` is on an explicit
allowlist with a reason (`_prisma_migrations`, `ai_prompt_versions`, `users`). Prompts are seeded
with the features that use them (P7-03+), by migration or later by the super-admin (Phase 10);
none exists yet. Chosen over a code-only registry because versions must stay addressable after a
deploy changes the code, and over a code registry synced into the table because there is nothing
to sync yet — that can be added when the first prompt lands.

### 7. Tests

- **Adapter contract suite** (`packages/ai/src/contract.test.ts`): one suite run against every
  adapter (`fake`, `none`): identity and enablement, chat metadata, structured success and invalid
  output, typed tool calls, disabled behaviour without retries, no content or key in logs. Then
  the call policy on the scripted fake: retries with exact backoff values, the delay cap and
  rate-limit hints, retry exhaustion, non-retryable codes, unclassified exceptions, content
  filter, timeouts (including an adapter that ignores its signal), caller abort, repair on/off,
  JSON Schema sent for output and tools, invalid tool calls, the circuit breaker, error JSON.
- Config: defaults per `NODE_ENV`, every setting, empty values, invalid values, fake refused in
  production, key redaction; **swapping**: the same code gets `fake` or `none` from config alone,
  model and policy reach the provider, a replacement factory plugs in through the registry, an
  unregistered id fails fast. API env tests: shared by API and worker, production rule, no echo.
- Architecture fixtures (§1); integration (`apps/api/test/ai.int.test.ts`): status route,
  configured provider and redacted logs, versions / activation / rollback / concurrent creates /
  typed failures, the immutability trigger, the partial unique index, the key CHECK, no `user_id`.
- Browser: `ai-secrecy.spec.ts` (§5).

## Consequences

- AI features can be built and tested end to end against `fake` before any vendor exists; in
  production AI is off and says so (`/ai/status`).
- **No user data is sent anywhere.** That stays true until the owner picks a provider and a
  privacy review covers what is sent, where it is processed, retention at the provider and
  consent (ROADMAP #51).
- A real adapter must classify its errors (`retryable`, `retryAfterMs`), honour the abort signal,
  read the key only through `AiSecretSource`, never put response bodies in errors, and pass the
  contract suite with its HTTP layer mocked.
- The breaker and retries are per process; a fleet-wide limit belongs to P7-02 (Redis).

## Alternatives considered

- **A vendor SDK or a multi-provider library** (e.g. an "AI SDK"): new dependencies, a provider
  choice by the back door, and their own retry/logging behaviour. Rejected until the owner decides.
- **AI code inside `apps/api` only:** cheaper, but the worker would import it through the API's
  exports and there would be no package boundary to keep it out of the browser.
- **An HTTP adapter skeleton now:** cheap to write but it would encode guesses about a vendor's
  wire format; deferred to the first real provider.
- **Prompts as code only / templates with a full engine (Handlebars, Mustache):** see §6; a
  template engine is a dependency and an injection surface we do not need.
