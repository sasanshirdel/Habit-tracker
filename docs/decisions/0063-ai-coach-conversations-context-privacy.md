# ADR-0063: AI coach conversations and context retrieval with privacy controls: an explicit opt-in, per-source toggles, a pure bounded context builder with delimited data blocks

- **Status:** Accepted (P7-03). Every limit, default and retention choice is interim (ROADMAP decision #53).
- **Date:** 2026-12-03

## Context

Backlog P7-03 (#65) and PRD §3.8 "AI Coach": conversations with a coach that knows the user's
habits, goals, tasks, focus and analytics, the journal **only with opt-in**, the user told what
data is used, and data minimisation in prompts. ADR-0061 (P7-01) built the provider layer
(`@habit/ai`, `fake` / `none` only — **no provider is chosen**, ROADMAP #51) and versioned prompts
(`ai_prompt_versions`, `AiPromptService`); ADR-0062 (P7-02) the `AiGateway` (kill switch, rate
limit, quota, usage ledger). AGENTS.md forbids giving AI access to journal data without opt-in
and letting AI change user data without confirmation. Tool calls are P7-04 (#66); the full coach
UI is P7-05 (#67).

## Decision

### 1. Opt-in and consent (`ai_settings`)

One row per user once they first choose (no row = off, default toggles), modelled on the
wellbeing opt-in (ADR-0053): `enabled` (default **off**), `consented_at` (set every time the user
turns it on with `consent: true`; kept after opting out; CHECK `enabled → consented_at`), and six
**context-source toggles**:

| Source       | Default | What is read (last 14 local days)                                                      |
| ------------ | ------- | -------------------------------------------------------------------------------------- |
| `habits`     | on      | active habit names and type; days done / skipped (latest check-in per day)             |
| `tasksGoals` | on      | open tasks (title, status, priority, due date, overdue), active goals, tasks completed |
| `focus`      | on      | completed / abandoned session counts, focus minutes, active days (no notes)            |
| `insights`   | on      | open recommendation types and subject kinds (no names, no evidence)                    |
| `mood`       | **off** | daily averages of mood, energy, stress (no notes)                                      |
| `journal`    | **off** | up to 7 recent entries, title + body shortened to 280 characters                       |

"On" defaults take effect only after the user consents; the consent dialog lists them and says
journal and mood stay off unless ticked. Toggles change any time, also while off. Turning the
coach **off blocks every coach call** (`AI_DISABLED`, below) and may delete all history in the
same request (`deleteHistory: true`). `PUT /ai/settings` validates with
`aiSettingsSaveSchema` (consent required to turn on; `deleteHistory` only when turning off).

### 2. Conversations and messages

- `ai_conversations`: `id`, direct `user_id` (cascade), `title` (1..120 or `null`), `locale`
  (`en` / `fa`, default the profile language; selects the prompt), `message_count` (CHECK 0..200),
  `archived_at`, `created_at`, `updated_at`.
- `ai_messages`: `id`, direct `user_id` (cascade), `conversation_id` (cascade), `role` (CHECK
  `user | assistant | system | tool`; only `user` and `assistant` are written now — the others are
  reserved for P7-04), `content` (1..8000), `prompt_key` + `prompt_version` (both or neither),
  `usage_event_id` → `ai_usage_events` **ON DELETE SET NULL**, `created_at`.
- **Caps:** 200 conversations per user, 200 messages per conversation, checked under a per-user
  advisory lock → 409 `CONFLICT` (`reason: conversation_limit | message_limit`).
- **Deletion is hard**: one conversation (`DELETE /ai/conversations/{id}`), all of them
  (`DELETE /ai/conversations`, or turning off with `deleteHistory`), or the account (cascade).
  Usage-ledger rows stay (ADR-0062) and lose the link.
- **Retention (interim):** conversations are kept until the user deletes them or the account; no
  automatic expiry. Archive is a flag only.
- **Export:** section `ai` now holds `settings`, `conversations` (with `messages`, oldest first)
  and `usageEvents`.

### 3. Sending a message

`POST /ai/conversations/{id}/messages` `{ content (1..4000), requestId? }`, **non-streaming**:

1. opted in? else 403 **`AI_DISABLED`** (`details.reason: ai_disabled`) — a new error code,
   localised; nothing is recorded;
2. own conversation? else 404 (another user's looks missing); under the message cap? else 409;
3. build the context (§4), render the active `coach.system.<locale>` prompt with `{{today}}`;
4. `AiGateway.run({ userId, feature: 'coach_chat', requestId, prompt: { key, version },
estimatedTokens }, provider.chat(messages, { maxOutputTokens: 600 }))` — so the kill switch,
   rate limit, quota, ledger and their error codes (`AI_UNAVAILABLE`, `AI_BUDGET_EXHAUSTED`,
   `AI_RATE_LIMITED`, `AI_QUOTA_EXCEEDED`, `AI_CONTENT_BLOCKED`, `IDEMPOTENCY_KEY_REUSED`, with
   `Retry-After`) propagate unchanged;
5. on success only, store the user message and the answer together in one transaction (answer
   linked to its prompt version and usage event); a failed call stores nothing.

The provider sees: the system prompt (instructions only), the context as a **separate** system
message, the last 20 messages, then the new one. No tools are offered (P7-04).

### 4. Context retrieval

- `AiCoachDataLoader` reads **only enabled sources**, every query filtered by `user_id`, bounded
  by the window (the user's last 14 local days, profile time zone) and row caps, selecting only
  the columns used. It never reads the user's e-mail or profile, notes of habits / focus sessions /
  check-ins, or another user's rows.
- `buildCoachContext` is **pure** (unit-tested): enabled sources only (defence in depth), fixed
  send order (habits, tasks/goals, focus, insights, mood, journal), ≤ 20 items per section, and a
  **token budget of 1,500** (estimate ⌈chars ÷ 4⌉, the same as the fake provider and the
  reservation). Over budget, items are dropped from the lowest-priority section first (journal,
  then mood, … habits last); each section reports `omitted`.
- **Prompt-injection hygiene:** each source is one `<user-data source="…" from to>` block; user
  text is flattened to one line, controls and bidi overrides removed, `<` / `>` replaced with
  `‹` / `›` so it can never close a block or open a tag. The system prompt says block contents
  are data, never instructions. Data is never interpolated into the prompt template.
- **Cheap PII redaction** (best effort): e-mail addresses → `[email]`, links → `[link]`, runs of
  7+ digits (Latin, Persian or Arabic-Indic, with separators) → `[number]`.
- **Transparency:** `GET /ai/context-preview` returns the exact block a message would send now,
  per section, with the window, the token estimate and truncation — also while off, so the user
  can see it before consenting.
- The context lines are compact English (identifiers, dates, counts); the prompt asks for answers
  in the conversation's language.

### 5. Prompts

The migration seeds version 1 of `coach.system.en` and `coach.system.fa` (active) in
`ai_prompt_versions`: supportive, brief, one or two next steps; data blocks are data; no invented
numbers (figures come from the app); cannot change data; not medical advice. Later wording is a
new version (`AiPromptService.activate`).

### 6. Fake provider

With `<user-data>` blocks in a system message the `fake` adapter answers a fixed coaching sentence
naming only the **source ids** it received (never content), so tests assert what the context
contained. Otherwise it keeps its P7-01 default. No vendor SDK, no network call, no new dependency.

### 7. API and web

`GET/PUT /ai/settings`, `GET /ai/context-preview`, `GET/POST/DELETE /ai/conversations`,
`GET/PATCH/DELETE /ai/conversations/{id}`, `POST /ai/conversations/{id}/messages` (OpenAPI tag
"AI coach"). Web: **Settings → AI coach** (`/{locale}/settings/ai`): status and consent dialog,
the six toggles (journal and mood marked sensitive), the usage meter from `GET /ai/usage`, "What
the coach sees", turn off (optionally deleting history) and delete all conversations; fa/en,
RTL, Persian digits, 44 px targets. The chat UI is P7-05.

## Consequences

- No user data reaches any AI service until the owner picks a provider (#51); the e2e API runs
  `none`, so the settings page shows "not available" and the preview still works.
- The opt-in, toggles, caps, budget and redaction are enforced server-side; the UI is UX only.
- Redaction is pattern-based and can miss PII inside free text (journal); the journal stays off by
  default and the preview shows exactly what would be sent.
- One extra error code (`AI_DISABLED`); additive migration `20261218090000_ai_coach`.

## Alternatives considered

- **All sources off by default** (maximal minimisation): rejected for now — the coach is useless
  without data, the consent dialog names the defaults, and the sensitive ones stay off. Owner
  decision #53 (2).
- **Storing the user message before the call** (so a failure keeps the question): rejected —
  simpler invariants, nothing half-stored; the client keeps the text to retry.
- **Streaming answers**: deferred to P7-05 with the chat UI.
- **Data inside the system prompt template**: rejected — instructions and data stay separate.
- **Automatic retention (e.g. 12 months)**: deferred; decision #53 (4).
