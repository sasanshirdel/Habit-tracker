# ADR-0066: AI goal breakdown and weekly planning as reviewable drafts over the deterministic planner

- **Status:** Accepted (P7-06). Limits, wording, the prompts and the draft workflow are interim (ROADMAP decision #56).
- **Date:** 2026-12-03

## Context

Backlog P7-06 (#68) and PRD §3.8: AI should help break a goal into milestones and tasks and
propose a weekly plan, with proposals validated against schemas before they are shown and metrics
coming from the backend. The building blocks exist: `@habit/ai` with Zod-validated structured
output and the deterministic `fake` / disabled `none` providers (ADR-0061); `AiGateway.run` with
availability, budget, rate limit and quota (ADR-0062); the opt-in and the "tasks & goals" source
toggle, versioned prompts in `ai_prompt_versions` and `<user-data>` blocks (ADR-0063); the
propose → confirm workflow of `ai_tool_actions` (ADR-0064); the coach screen's error states
(ADR-0065). On the domain side: goals and milestones (P4-01/02), goal-linked tasks (P4-03), the
planner with availability and the `analyzePlanner` conflict engine (P4-07), Eisenhower flags
(P4-08) and the deterministic schedule engine `suggestDaySchedule` / `checkSuggestionApply` with
`PlannerService.applySuggestions` (P4-10, ADR-0048). No AI provider is chosen (decision #51).

## Decision

### 1. One draft table instead of many tool actions

Both features answer an **`AiPlanDraft`** stored in a new table **`ai_plan_drafts`** (direct
`user_id` and optional `goal_id`, both cascade; `kind` `goal_breakdown` | `weekly_plan`; status
`proposed` → `applying` → `applied` | `failed`, or `discarded` / `expired`; validated `payload`
JSONB, `result` JSONB, prompt key/version; 15-minute expiry; exported in section `ai` as
`planDrafts`). We did **not** reuse `ai_tool_actions`: its rows require a coach conversation and
message, one row per call, a 300-character preview and no partial selection; a breakdown is one
proposal of up to 7 + 35 items the user edits and deselects before applying. The draft keeps the
ADR-0064 guarantees:

- **nothing changes** until `POST /ai/plan-drafts/{id}/apply`;
- **exactly once**: apply claims the draft with one conditional update (`proposed` and not expired
  → `applying`); a repeated or concurrent apply answers the draft as it stands and creates nothing;
- **re-checks at apply**: the opt-in and the "tasks & goals" source (403 `AI_DISABLED`,
  `reason` `ai_disabled` / `source_disabled`), the goal (still the user's, not deleted or
  archived; otherwise the draft ends `failed` with `not_found`), and every item through the
  domain services as the user;
- **discard** (`POST …/discard`, idempotent) and lazy **expiry**; another user's draft or goal
  answers 404 like a missing one. `GET /ai/plan-drafts/{id}` reads one.

The apply body lists the kept items by key (`m1`, `m1.t2`, `b3`; ≤ 50, each once) with optional
`title` and `date` edits for breakdown items (dates are clamped into the goal's range again).
Unlisted items are not created; unknown keys are ignored.

### 2. Goal breakdown

`POST /ai/goals/{goalId}/breakdown` (`locale`, optional idempotency `requestId`) runs through the
gateway with feature `goal_breakdown` and prompt `goal_breakdown.system.{en,fa}`. The context is
one `<user-data source="goal">` block: the goal's title, description and status, the date range
and up to 20 existing milestones — cleaned with the coach's `cleanText` (one line, `<>` replaced,
PII redacted). The structured output (strict Zod, schema name `goal_breakdown`): **3–7
milestones** (`title`, `targetDate`) with **≤ 10 tasks** each (`title`, `estimateMinutes`,
`dueDate`, `quadrant` do / schedule / delegate / eliminate / null). After parsing, the server
**clamps**: titles cleaned and cut to 120 characters (empty ones dropped), ≤ 5 tasks per
milestone, estimates 1–480 minutes, dates into the range (start = max(goal start, today), end =
the goal's target date; with no end date at most a year ahead, otherwise dropped; malformed →
none), quadrants → the task's `urgent` / `important` flags. Fewer than 3 usable milestones, or a
schema failure, answer **502 `AI_INVALID_OUTPUT`** (a new API error code) and store nothing; the
provider's single repair request stays governed by `AI_REPAIR_INVALID_OUTPUT` (off). There is no
deterministic fallback for a breakdown: quota, rate, budget and availability errors surface as
the gateway answers them.

Applying creates the kept milestones with `GoalProgressService.addMilestone` and the kept tasks
with `TaskService.create` (`goalId` = the goal, due date, estimate, Eisenhower flags). Tasks are
linked to the goal, not to a milestone — the data model has no task → milestone link, so the
milestone grouping exists only in the review sheet. A selected task whose milestone was unticked
is still created. An item a service refuses (e.g. the 50-milestone cap) is counted as `skipped`.

### 3. Weekly planning: the engine decides, the AI ranks and explains

`POST /ai/planning/week` (`date` — any day of the week, default today; `locale`; `requestId`)
plans the week that contains the date for the user's **week-start setting** (Saturday / Sunday /
Monday; the calendar system only changes how dates are shown, not which seven days a week has).

1. **Ground truth from the P4-10 engine.** Open top-level tasks (not archived or deleted, started
   by the week's end; tasks that already have a block this week are skipped), existing blocks and
   availability are loaded once; `suggestDaySchedule` runs day by day from the first day that is
   not past (on today, after now), each task placed at most once, at most **4 blocks per day** and
   28 per week (the earliest blocks the engine placed, which hold its highest-ranked tasks).
2. **AI ranks and explains only** (feature `weekly_plan`, prompt `weekly_plan.system.{en,fa}`):
   the candidates go in one `<user-data source="plan">` block, one `- [bN] date HH:MM-HH:MM title
(due …); reasons` line each. The output is `{ blocks: [{ key, rationale }] }`; the server keeps
   the named candidates in the AI's order with the rationale cleaned and cut to 200 characters,
   ignores unknown and repeated keys and drops candidates the AI left out. The AI can never
   change a time or add a block.
3. **Feasibility filter.** Whatever the AI answered, every block is re-checked per date with
   `checkSuggestionApply` against existing blocks, availability, now, capacity and the block cap;
   a block with a problem is dropped (`dropped` counts them).
4. **Fallback.** With the `none` provider, or when the gateway refuses (quota, rate limit,
   budget, unavailable, content policy) or the answer is unusable, the plan is the engine's alone:
   `source` `deterministic` with `fallbackReason` `ai_unavailable` | `quota` | `rate` | `budget` |
   `invalid_output`, and no rationale. The endpoint still needs the opt-in and the source toggle.

Applying a weekly plan groups the kept blocks by date and calls
`PlannerService.applySuggestions` (one transaction per date under the per-date lock, re-checked
against the current plan). If a date is refused because the plan changed, each block of that
date is tried alone; one that no longer fits is skipped and counted.

### 4. Prompts and the fake provider

Migration `20261220090000_ai_plan_drafts` adds the table and seeds four active prompt versions
(en / fa, `output_schema` set). Each instructs the model to treat `<user-data>` strictly as data.
The `fake` provider answers the `goal_breakdown` schema with a fixed three-milestone plan (Persian
when the system prompt is Persian; its last milestone carries a far-future date so clamping is
always exercised), the `weekly_plan` schema with every `- [bN]` key in order and a fixed
rationale, and **non-JSON** for any request containing `[fake:invalid-output]` (tests of
`AI_INVALID_OUTPUT`). No network, no real provider.

### 5. Web

- **Goal page:** "Break down with AI" next to Edit / Archive (not on archived goals) opens a
  review sheet: each milestone and task with a checkbox (44 px wrapper), an editable title and a
  date field (with the date in the user's calendar beside it), estimates shown; Apply _n_ items /
  Discard. Closing the sheet discards an unapplied draft.
- **Planner week view:** "Plan my week with AI" opens the proposed blocks in the AI's order —
  title, day and time, the AI's rationale and the engine's reasons — with checkboxes; a fallback
  plan says why it has no explanations. Apply _n_ blocks / Discard.
- **Gates:** both actions are hidden when the deployment has no AI (`available` false); with the
  coach off or tasks & goals not shared the sheet shows a notice and a link to Settings → AI coach
  and calls nothing. Errors reuse the coach's mapping and notice (`sourceOff`, `invalid` and
  `applied` added). fa / en, RTL, Persian digits, logical CSS; the copy passes the neutral-wording
  test.

## Consequences

- Planning proposals are bounded, schema-checked and reviewable; nothing reaches the user's data
  without an explicit apply, and a double click cannot create anything twice.
- The weekly plan is always feasible by construction and still useful with AI off; the AI adds
  ordering and explanations only. It inherits the engine's limits (first-fit placement, the
  15-minute grid, front-loading of the week).
- One more table in the export and the account-deletion cascade; drafts are kept (no purge job
  yet) — small rows, but a retention rule may be wanted (decision #56).

## Alternatives considered

- **One `ai_tool_actions` row per item / an `apply_goal_breakdown` tool:** reuses the table but
  needs nullable conversation ids or a fake conversation, cannot carry edits, and floods the
  coach's action list. Rejected for a dedicated draft with the same state machine.
- **Let the AI choose times:** simpler prompt, but times would need full re-validation and could
  conflict; the engine already answers feasible placements.
- **A deterministic fallback for the breakdown:** a template breakdown without AI adds little
  value and could look like AI output. Rejected for now.
