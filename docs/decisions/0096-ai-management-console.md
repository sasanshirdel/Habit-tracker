# ADR-0096: AI management console part 1 — runtime AI overrides read on every call, aggregate-only usage views, prompt version activation

- **Status:** Accepted (P10-09 part 1). Every choice below is interim (ROADMAP decision #86).
- **Date:** 2026-12-14

## Context

Backlog P10-09 (#95), PRD §4 "AI Management": configure AI providers, available models, the default
model, usage limits and plan quotas; view usage, token consumption, estimated costs and errors;
disable an unavailable provider; configure fallback models. API keys belong in a secret-management
system, are write-only in the UI and are never displayed. Acceptance criterion: **changes take
effect without a redeploy and are audited.**

What already exists: the provider layer `@habit/ai` (ADR-0061; only the `fake` and `none` adapters —
**no AI provider is chosen**, decision #51), one `AiGateway` with quotas, rate limit, budget and a
metadata-only ledger `ai_usage_events` (ADR-0062), plan monthly limits `ai.monthly_requests` /
`ai.monthly_tokens` (ADR-0075, editable through plan draft versions, ADR-0095), stored prompt versions
`ai_prompt_versions` with activation (ADR-0061 §6), the `ai_coach` module switch (ADR-0091), and the
admin platform: permission catalogue with `ai.read` (Owner, Super Admin, Read-Only Analyst) and
`ai.config.write` (Owner, Super Admin; step-up) — decision #76 —, `AdminAuditService` as the single
writer, and audited customer-record reads (ADR-0094, ADR-0095).

Binding constraints: no user conversation content in the admin (privacy; decision #84 (5)), no real
provider call in tests, API keys stay in the environment / secret store, AI never changes user data
without confirmation, additive migrations only, no new dependency.

## Decision

### 1. Runtime overrides in one singleton table, read by the gateway on every call

Additive migration `20270118090000_ai_runtime_settings`: `ai_runtime_settings` (id = 1 by CHECK,
row inserted by the migration with no override, so applying it changes nothing):
`provider_enabled` (default true), `model`, `quota_daily_requests`, `quota_daily_tokens`,
`quota_monthly_requests`, `quota_monthly_tokens`, `rate_per_minute`, `budget_monthly_micros`
(BIGINT ≤ 2^53 − 1), `updated_at`. Every override is NULL = the `AI_*` environment value applies;
CHECKs pin the same ranges as the environment variables. System data: no user id, no credential,
not exported (privacy-test allowlist).

`AiRuntimeSettingsService.read()` is one primary-key read; `AiGateway.settings()` applies it to the
environment (`effectiveAiSettings`, pure) **on every call**, so a change reaches every API and worker
process on its next AI call — no cache, no invalidation, no restart. The read costs one indexed
query per AI call, negligible next to a provider call. Precedence:

- **Provider switch:** `provider_enabled = false` → 503 `AI_UNAVAILABLE` with
  `details.reason = disabled_by_admin`, nothing recorded (like `none`). `true` never enables a
  provider the environment does not configure: `none` stays off. `/ai/status`, the coach settings'
  `available` and the planner fallback read `AiGateway.available()`.
- **Model:** honoured only while it is one of `AiConfig.modelOptions` = the effective `AI_MODEL`
  plus the new optional env **`AI_MODEL_OPTIONS`** (comma-separated, same syntax, ≤ 20). The gateway
  hands features a provider whose default model is the selection (`providerWithModel`); the ledger
  records it. A stored model no longer configured is ignored (the environment model applies).
- **Limits:** daily = override ?? env; monthly = **plan limit** ?? override ?? env (a plan's limits
  still win, ADR-0075); rate and budget = override ?? env (`0` budget = every call refused,
  `AI_BUDGET_EXHAUSTED`). An admin cannot remove an environment budget cap (NULL means "use env").

### 2. Admin API `/api/v1/admin/ai` (not in OpenAPI)

| Route                                                          | Permission                               | Notes                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET config`                                                   | `ai.read`                                | provider id, `configured`, **`apiKeyConfigured` yes / no only**, admin switch, effective / environment / override of model (+ options), limits, rate, budget (+ currency), published plans' monthly AI limits (read-only — edited as plan drafts), the `ai_coach` switch (the kill switch, changed on the System page; not duplicated), `updatedAt` |
| `PUT config`                                                   | `ai.config.write` (step-up)              | the **whole** override set + `reason` + UUID `requestKey`; strict body (an `apiKey` field is 400); a model outside the options → 400 `VALIDATION_FAILED` (`body.model`, `model_not_configured`), audited `refused`                                                                                                                                  |
| `GET usage?days=1\|7\|30\|90`                                  | `ai.read`                                | aggregates of `ai_usage_events` over whole UTC days: requests by status, succeeded / failed / refused by limits / refused by content policy, tokens, cost **per currency**, distinct users count, per day (every day, zeros included), per provider + model, per feature, error codes ranked                                                        |
| `GET users/:userId/usage?days`                                 | `ai.read` **and** `users.read` (service) | one account's counts by **id only**; 404 for unknown / soft-deleted; audited `admin.ai.user_usage_viewed` before the answer (fail closed); without `users.read` 403 `ADMIN_PERMISSION_DENIED`, audited `admin.access.denied`                                                                                                                        |
| `GET prompts`                                                  | `ai.read`                                | every prompt key with versions: number, active, output schema, model hint, template **length**, created — never the template text                                                                                                                                                                                                                   |
| `POST prompts/:key/activate` `{ version, reason, requestKey }` | `ai.config.write` (step-up)              | activates an existing version (rollback) through `AiPromptService.activateIn` in the audit transaction; unknown version 404 (audited `refused`)                                                                                                                                                                                                     |

Writes take the advisory lock `habit:ai-settings`, find a replay by the request key in the audit log
(`details.attemptId`, like ADR-0095) and answer `changed: false` with no second change or record;
the audit record (`admin.ai.config_changed` / `admin.ai.prompt_activated`, target `ai_config` /
`ai_prompt`) carries before / after as flat scalars, the reason, the role and whether anything
changed, in the same transaction. `dailyTokens` / `monthlyTokens` were added to the redaction guard's
safe keys (they are counts; the word "tokens" would otherwise redact them). Model ids of 24+
characters may still be redacted by the credential-shape check; accepted.

**No conversation content:** no admin query touches `ai_conversations`, `ai_messages`,
`ai_plan_drafts`, `ai_tool_actions` or `ai_settings`; the ledger has no content column (ADR-0062).
The aggregate views carry no user id or e-mail.

### 3. What part 1 does not build (owner questions, decision #86)

- **Choosing / adding a provider or entering an API key in the UI** — no real adapter exists (#51);
  keys stay in the environment / secret store and the console shows "configured yes / no". A
  write-only key field needs a secret store the API can write to (none is chosen).
- **Fallback models** — needs a second adapter / model chain in the provider layer and a policy for
  when to fall back (cost, privacy); not built.
- **Per-plan usage breakdown** — the ledger does not record the plan at call time; a column would be
  needed.
- **Creating / editing prompt templates** in the console (review and approval flow) — only
  activation of stored versions.

## Consequences

- An operator can switch AI off, tighten or loosen global limits, change the rate or budget and
  roll back a prompt in seconds, audited, without a deploy; the environment stays the default and
  the ceiling for what exists (providers, models, keys).
- Every AI call does one more primary-key read; with no cache there is no propagation delay.
- The ADR-0062 budget kill switch, the ADR-0091 `ai_coach` module switch and the new provider switch
  are three distinct levers: budget (money), module (feature visible to customers, 503
  `FEATURE_UNAVAILABLE`), provider (calls refused, feature visible). The console shows all three.

## Alternatives considered

- **A generic key / value configuration table** — weaker typing and CHECKs for values that change
  spending; a typed singleton was chosen (ADR-0093 also declined a generic store).
- **Redis-cached settings with invalidation** (like ADR-0091) — faster reads but a propagation window
  and a fail-open question for a money control; the per-call database read is simpler and exact.
- **Let the admin pick any model string** — a typo or an unapproved model would reach the provider;
  the server-configured allowlist keeps model approval a deployment decision.
- **Duplicate the kill switch in the AI console** — two writers for one state; the console links to
  the System page instead.
