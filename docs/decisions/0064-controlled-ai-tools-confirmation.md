# ADR-0064: Controlled AI tools: a server-side allowlist, owner-scoped execution through domain services, and a confirm-once proposal workflow

- **Status:** Accepted (P7-04). Every limit, the tool set and the expiry are interim (ROADMAP decision #54).
- **Date:** 2026-12-03

## Context

Backlog P7-04 (#66) and PRD §3.8: the coach may read the user's analytics, habits, goals and
tasks and **suggest** habits, tasks, schedule changes and plans, but **writes need the user's
confirmation**, and tools must enforce the same authorization as the API. AGENTS.md forbids
letting AI change user data without confirmation. ADR-0061 gave `@habit/ai` typed tools
(`defineTool`, Zod-validated calls, `AI_INVALID_OUTPUT` on a bad call); ADR-0062 the `AiGateway`
(kill switch, rate limit, quota, usage ledger); ADR-0063 the coach (opt-in, six source toggles,
`<user-data>` context, `POST /ai/conversations/{id}/messages`, non-streaming). No real provider
is chosen (ROADMAP #51); the full chat UI is P7-05 (#67).

## Decision

### 1. A server-side allowlist (`AI_TOOL_REGISTRY`)

Six tools in `apps/api/src/modules/ai/ai-tools.registry.ts`, each a `defineTool` with a **strict**
Zod schema (unknown keys refused; the JSON Schema sent to the provider has
`additionalProperties: false`), a **risk class**, the **source toggle** it needs, a `prepare`
(ownership / eligibility), a bilingual `preview` and a `run` that calls the existing service:

| Tool                     | Risk  | Source       | Runs through                                                  |
| ------------------------ | ----- | ------------ | ------------------------------------------------------------- |
| `list_today_tasks`       | read  | `tasksGoals` | owner-scoped query: open tasks due today or overdue (≤ 20)    |
| `get_goal_progress`      | read  | `tasksGoals` | `GoalProgressService.get` (summary only)                      |
| `create_task`            | write | `tasksGoals` | `TaskService.create` (title, optional due date and priority)  |
| `create_habit`           | write | `habits`     | `HabitService.create` (yes/no habit, every day or weekdays)   |
| `log_habit_check_in`     | write | `habits`     | `HabitCheckInService.checkIn` (`set` 1; yes/no habits only)   |
| `schedule_planner_block` | write | `tasksGoals` | `PlannerService.createBlock` (focus / break / event; no task) |

There are **no destructive tools**: no delete, archive, account, security, session or export
action, and no tool takes a free-form id of anything but the user's own habit or goal. Mood and
journal never unlock a tool. Experiments from recommendations were left out of the starter set
(their lifecycle has its own confirmation in the UI); adding a tool is a code change reviewed
like any other endpoint.

The model is offered **only the tools whose source the user shares**; a call to anything else is
refused by `validateToolCalls` (ADR-0061) or, defensively, by the service.

### 2. Authorization

- Every tool runs **as the requesting user** through the domain service, so the service's own
  ownership checks, validation and idempotency apply. Tool input never carries a user id.
- **Ids from the model are never trusted**: `prepare` looks the habit or goal up with the user's
  id (not deleted); another user's record answers exactly like a missing one and the call is
  **refused** (`refusedToolCalls: [{tool, reason: 'not_found'}]`) — nothing is stored.
- Gate: `ai_settings.enabled` (403 `AI_DISABLED`, ADR-0063) and the tool's source toggle, both
  **at proposal and again at confirm**.
- Caps: **3 tool calls per answer** and **50 per user per rolling 24 hours**; more are refused
  with reason `limit`. Each answer still goes through `AiGateway` (quota, rate limit, kill switch);
  confirming costs no AI call.

### 3. Proposals and the confirm-once workflow (`ai_tool_actions`)

Additive migration `20261219090000_ai_tool_actions`: `ai_tool_actions` with a direct `user_id`
(cascade), `conversation_id` and `message_id` (the assistant message; both cascade), `tool_name`
(CHECK pattern), `risk` (`read` | `write`), the **validated input** (`jsonb`), `preview_en` /
`preview_fa` (≤ 300 characters; `fa` with Persian digits), `status`, `idempotency_key`
(`<messageId>:<index>`, unique per user — one row per tool call), `result_type` / `result_id`
(what an executed write created; both or neither), `error_code`, `expires_at`, `decided_at`,
`executed_at`, timestamps. Indexes: `(user_id, status, created_at desc)`, conversation, message.

State machine:

```
proposed ──confirm──▶ confirmed ──▶ executed (result)
    │                          └──▶ failed (error_code)
    ├──reject──▶ rejected
    └──(15 min)──▶ expired
read tools: recorded directly as executed
```

- **Write tool calls only become `proposed` rows**, stored in the same transaction as the two
  messages; nothing else changes. The message answer carries them (`toolActions`) and any refused
  calls (`refusedToolCalls`).
- `POST /ai/tool-actions/{id}/confirm` — the claim is one conditional
  `UPDATE … SET status='confirmed' WHERE status='proposed' AND expires_at > now()`: exactly one
  request wins, so a double or concurrent confirm **never runs the action twice** (the others get
  the action as it stands). The winner re-checks the opt-in and source toggle, **re-validates the
  stored input** against the tool schema, re-runs `prepare` (the habit may have been deleted) and
  calls the service; the row ends `executed` (with `result`) or `failed` (with a machine-readable
  `error_code`, never a message). Habit check-ins also pass the action id as the service's
  `operationId`. Repeating a confirm on a decided action returns it unchanged (200).
- `POST /ai/tool-actions/{id}/reject` → `rejected`; idempotent; 409 `CONFLICT` with
  `details.reason` `expired` | `rejected` | `already_decided` where a transition is impossible.
- `GET /ai/tool-actions?status&conversationId` — newest first, ≤ 100; proposals past
  `expires_at` are marked `expired` first (lazy expiry; no job).
- Another user's action is **404** like a missing one, for every route.
- **Read tools run inside the turn** (as the user, after the model answered) and are recorded as
  `executed`; their result is returned once in `toolActions[].data` and **never stored**. They
  are not fed back to the model for a second round-trip in this phase (one provider call per
  message; P7-05 decides on multi-step tool use with streaming).
- **Undo is deferred**: an executed create can be removed through the normal API (tasks and
  habits have their own restore windows).

### 4. Privacy, export and audit

`ai_tool_actions` is exported in section `ai` as `toolActions` (tool, risk, status, input,
previews, result reference, error code, times); it cascades from the user and from its
conversation (deleting a conversation removes its actions, not what they created). Inputs,
previews and read results are never logged; a failed execution logs only the tool name and error
code. There is no general audit log yet; the action rows are the audit trail of what the coach
proposed and what the user decided.

### 5. Prompt injection

The model's tool calls are treated as untrusted suggestions: the allowlist, strict schemas,
ownership lookups, toggles, caps and — for every write — the user's explicit confirmation
against a server-written preview stand between a manipulated answer and the user's data. Data in
`<user-data>` blocks remains data (ADR-0063). The coach prompt v1 is unchanged: it already says
the coach cannot change data itself.

### 6. Fake provider

`AI_PROVIDER=fake` turns fixed test phrases (one per line, English or Persian — `create task: …`,
`عادت بساز: …`, `log habit <uuid> [date]`, `plan focus <date> HH:MM-HH:MM <title>`,
`goal progress <uuid>`, `list today`) into calls of the **offered** tools, so tests drive the
whole workflow with no network.

### 7. Web

API only in this item; the confirm / reject cards belong to the coach chat UI (P7-05, #67), which
renders `toolActions` from the message answer and `GET /ai/tool-actions?status=proposed`.

## Consequences

- No coach answer can change data; only an explicit confirm can, once, through the same code
  path as the normal API.
- A crash between the claim and the end of execution leaves an action `confirmed` (it is never
  run twice); a sweeper that marks such rows failed is a follow-up.
- The tool set is small by design; each new tool needs its own risk review.

## Alternatives considered

- **Auto-run writes with an undo window** — rejected: AGENTS.md and the PRD require confirmation.
- **Trusting model-supplied ids and relying on the service's 404** — the services would refuse,
  but storing a proposal pointing at another user's record would leak its existence through the
  preview; refusing at proposal is stricter.
- **A second model call with read-tool results** — doubles cost and quota per message; deferred to
  P7-05 with streaming.
