# ADR-0065: AI coach screen: non-streaming chat, inline confirm cards and a fake-provider browser suite

- **Status:** Accepted (P7-05). Layout, wording and the e2e provider choice are interim (ROADMAP decision #55).
- **Date:** 2026-12-03

## Context

Backlog P7-05 (#67) and PRD §3.8: the coach needs a chat screen in both languages with clear
confirmations and a usage display. ADR-0063 gave the opt-in, the conversation API (non-streaming,
caps 200 / 200, rename and archive through `PATCH`) and Settings → AI coach; ADR-0064 gave tool
actions — write proposals with en/fa previews that expire after 15 minutes and run once on
`POST /ai/tool-actions/{id}/confirm`; ADR-0062 the quota and rate-limit errors. The section
`/{locale}/coach` was a placeholder since P1-11, already in the sidebar and the phone "More" sheet.
Production runs the `none` provider (AI off) until the owner chooses one (decision #51), and the
`fake` provider is refused with `NODE_ENV=production` (ADR-0061).

## Decision

### 1. Route and layout

`/{locale}/coach` replaces the placeholder (same navigation entries). The server renders only the
frame; data loads after the `AuthGate` (ADR-0020). State in the URL: `?c=<conversation>` and, on
phones, `?view=list`. From `md` the conversation list and the thread sit side by side; on phones
the thread is the default view and the list is its own view behind a header link.

- **States, in order:** settings error → loading → **not available** (`available` false — the
  `none` provider) → **consent needed** (link to Settings → AI coach) → the workspace.
  `GET /ai/settings` carries `available` (the same as `GET /ai/status` `enabled`), so one request
  decides both gates.
- **List:** newest first, archived ones in a collapsed "Archived (n)" group, "New conversation"
  link. **Thread header:** title (or "Untitled conversation"), compact usage meter (today's
  requests from `GET /ai/usage`), rename (dialog), archive / restore, delete (confirm dialog).
- **No empty conversations:** a new conversation is created by its first message
  (`POST /ai/conversations` with the UI locale, then the message), then the URL switches to it.
  Three suggested questions fill the composer (they do not send).

### 2. Messages and composer

- Bubbles in an `<ol>` inside `role="log"` (polite announcements of new messages without moving
  focus); the user's at the inline end (`ms-auto`), the coach's at the start; `dir="auto"` per
  bubble for mixed Persian / Latin text; logical CSS only.
- **Markdown-lite** (`parseRich`): blank lines → paragraphs, `- `, `* `, `1. ` → lists,
  `**bold**`. Everything else is literal text rendered by React — no HTML, no
  `dangerouslySetInnerHTML`, no links from the model.
- **Composer:** Enter sends, Shift+Enter is a new line, an Enter while an input method composes
  (`isComposing` or `keyCode` 229, e.g. Persian keyboards) never sends; 4,000-character counter
  with an inline error; while sending the textarea is **read-only, not disabled**, so it keeps the
  focus, and the send button is disabled; the draft is kept when a send fails and cleared on
  success; focus returns to the composer after each send. A `role="status"` line says "The coach
  is writing a reply…" and then "The coach replied." The pending question shows as a dimmed bubble.
  Each send carries a fresh `requestId`. Non-streaming (one request per message).
- A one-line disclaimer under the composer: the coach can be wrong and is not medical or
  psychological advice (interim wording, decision #55).

### 3. Tool-action cards

Cards are rendered under the assistant message that made the call, from
`GET /ai/tool-actions?conversationId=…` (every status, newest first, ≤ 100) merged with the
`toolActions` of the message answer. A write proposal shows the preview in the UI language, "Waiting
for your confirmation · Expires in N minutes" (ticks every 15 s; past `expiresAt` it shows as expired
at once) and Confirm / Reject. A click is ignored while a decision is in flight (the API also runs a
confirm only once). Outcomes: **done** with a link (task → `/tasks`, habit → `/habits/{id}`,
check-in → its habit, planner block → `/planner?view=day&date=…`), **couldn't be done** with the
error code, **rejected**, **expired**. Read lookups show as a "Looked up" card without buttons.
After an execution the `tasks`, `habits`, `planner` and `goals` query caches are invalidated.
Refused tool calls are summarised in one info line.

### 4. Errors

`coachErrorInfo` maps errors to friendly fa/en messages: `AI_QUOTA_EXCEEDED` with the reset time
(user's zone and calendar), `AI_RATE_LIMITED` with the seconds to wait, `AI_UNAVAILABLE`,
`AI_BUDGET_EXHAUSTED`, `AI_DISABLED` (with a settings link), `AI_CONTENT_BLOCKED`, 409 caps
(`conversation_limit`, `message_limit`) and an expired proposal; anything else falls back to the
generic `apiErrors` text. The screen's own copy passes the neutral-wording test of insights.

### 5. Browser suite runs the `fake` provider

The Playwright API now starts with `NODE_ENV=test`, `AI_PROVIDER=fake` and
`API_DOCS_ENABLED=false` (was `NODE_ENV=production`, provider `none`). In the API, `NODE_ENV`
only chooses the AI default, the docs default (pinned off) and log defaults (`LOG_LEVEL` is set),
so nothing else changes. The production rule "no fake provider" stays untouched. The `none`
state of the screen is covered by intercepting `GET /ai/settings` in the browser. The secrecy spec
now expects `{ enabled: true, provider: 'fake' }` and still checks that the key never leaks.

## Consequences

- The coach is usable end to end in both languages, and every write still needs an explicit tap.
- With the `none` provider (production today) the screen only explains that the coach is not
  available yet.
- No new dependency, no schema change, no API change, no network or provider call.
- The browser suite's API no longer runs with `NODE_ENV=production`; production-only behaviour of
  the API, if any is added later, needs its own check.

## Alternatives considered

- **Streaming** (SSE) — the API is non-streaming (ADR-0063); deferred to decision #55.
- **Mock the whole AI API in the browser** — would not prove that a confirmed proposal creates a
  real task; rejected.
- **An override that allows `fake` with `NODE_ENV=production`** — weakens a production guard;
  rejected.
- **A dropdown menu for conversation actions** — three labelled 44 px icon buttons keep focus
  return simple and work the same on phones.
