/**
 * AI status (backlog P7-01, ADR-0061): whether AI features can run on this deployment. Carries no
 * key, model or configuration detail beyond the provider id (`none` = AI off).
 */
export interface AiStatusResponse {
  /** False with the `none` provider (the production default until the owner picks a provider). */
  enabled: boolean;
  /** Provider id from the server config (`none`, `fake`; a vendor id once one is added). */
  provider: string;
}

/** `used` of `limit` in one period (P7-02, ADR-0062). `used` may pass `limit` by one call's overrun. */
export interface AiUsageAmount {
  used: number;
  limit: number;
}

/** One quota period: the user's local day, or the month of their calendar. */
export interface AiUsagePeriod {
  /** First and last local date (`YYYY-MM-DD`, Gregorian) of the period. */
  start: string;
  end: string;
  /** Instant (ISO 8601 UTC) the counters start again: local midnight after `end`. */
  resetsAt: string;
  requests: AiUsageAmount;
  tokens: AiUsageAmount;
}

/**
 * Answer of `GET /ai/usage` (P7-02, ADR-0062): the signed-in user's AI usage against their limits
 * for today and this month, in their time zone and calendar. No cost or price is shown to users.
 */
export interface AiUsageResponse {
  /** Same as `AiStatusResponse.enabled`. */
  enabled: boolean;
  timeZone: string;
  calendar: 'gregorian' | 'solar_hijri';
  today: AiUsagePeriod;
  month: AiUsagePeriod;
  /** Requests allowed per minute (across devices). */
  ratePerMinute: number;
}

/** The limit a `AI_QUOTA_EXCEEDED` error reports. */
export type AiLimitName = 'daily_requests' | 'daily_tokens' | 'monthly_requests' | 'monthly_tokens';

/**
 * `details` of the AI errors (`AI_RATE_LIMITED`, `AI_QUOTA_EXCEEDED`, `AI_BUDGET_EXHAUSTED`,
 * `AI_UNAVAILABLE`, `AI_CONTENT_BLOCKED`). `retryAfterSeconds` matches the `Retry-After` header.
 */
export interface AiErrorDetails {
  retryAfterSeconds?: number;
  limit?: AiLimitName;
  resetsAt?: string;
  /** Machine-readable cause of `AI_UNAVAILABLE`, e.g. `disabled`, `rate_limiter_unavailable`, `AI_TIMEOUT`. */
  reason?: string;
}

/**
 * Data sources the AI coach may read (P7-03, ADR-0063). Each is a separate opt-in toggle in the
 * user's AI settings; `journal` and `mood` (sensitive) are off by default.
 */
export const AI_CONTEXT_SOURCES = [
  'habits',
  'tasksGoals',
  'focus',
  'insights',
  'mood',
  'journal',
] as const;
export type AiContextSource = (typeof AI_CONTEXT_SOURCES)[number];
export type AiContextSources = Record<AiContextSource, boolean>;

/** Defaults of the source toggles before the user changes them (ADR-0063 §3). */
export const AI_CONTEXT_SOURCE_DEFAULTS: Readonly<AiContextSources> = {
  habits: true,
  tasksGoals: true,
  focus: true,
  insights: true,
  mood: false,
  journal: false,
};

/** Limits of AI coach conversations (P7-03, ADR-0063 §2). The database and the API enforce them. */
export const AI_COACH_LIMITS = {
  conversationsMax: 200,
  messagesPerConversationMax: 200,
  titleMaxLength: 120,
  messageMaxLength: 4000,
  /** Days of history the context covers, today included. */
  contextDays: 14,
  /** Estimated-token budget of the context block (⌈characters ÷ 4⌉). */
  contextTokenBudget: 1500,
  /** Earlier messages of the conversation sent with a new one. */
  historyMessages: 20,
  maxOutputTokens: 600,
} as const;

/** Answer of `GET /ai/settings` and `PUT /ai/settings` (P7-03, ADR-0063). */
export interface AiSettings {
  /** The user's opt-in to the AI coach (off until they consent). */
  enabled: boolean;
  /** When the user last consented (UTC); kept after opting out, `null` if never. */
  consentedAt: string | null;
  sources: AiContextSources;
  /** Conversations the user keeps (also while off, so they can be deleted). */
  conversationCount: number;
  /** Whether the deployment can run AI at all (`GET /ai/status` `enabled`). */
  available: boolean;
}

export type AiMessageRole = 'user' | 'assistant';

export interface AiConversationSummary {
  id: string;
  /** `null` until the user names it; the UI shows a localised placeholder. */
  title: string | null;
  locale: 'en' | 'fa';
  messageCount: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiConversationMessage {
  id: string;
  role: AiMessageRole;
  content: string;
  /** Prompt version an assistant message was generated with (`null` on user messages). */
  promptKey: string | null;
  promptVersion: number | null;
  createdAt: string;
}

export interface AiConversationList {
  items: AiConversationSummary[];
}

export interface AiConversationDetail extends AiConversationSummary {
  /** Oldest first. */
  messages: AiConversationMessage[];
}

/** Answer of `POST /ai/conversations/{id}/messages`: the stored question and the coach's answer. */
export interface AiMessageExchange {
  conversation: AiConversationSummary;
  userMessage: AiConversationMessage;
  assistantMessage: AiConversationMessage;
  /**
   * P7-04 (ADR-0064): the tool calls of this answer that were accepted — write proposals waiting
   * for your confirmation (`proposed`) and read-only lookups already run (`executed`, with `data`).
   */
  toolActions: AiToolAction[];
  /** Tool calls that were dropped (not yours, not allowed, over a cap); nothing was stored. */
  refusedToolCalls: AiRefusedToolCall[];
}

/** The AI tools of the server allowlist (P7-04, ADR-0064). */
export const AI_TOOL_NAMES = [
  'create_habit',
  'create_task',
  'get_goal_progress',
  'list_today_tasks',
  'log_habit_check_in',
  'schedule_planner_block',
] as const;
export type AiToolName = (typeof AI_TOOL_NAMES)[number];

/** `read` runs inside the turn; `write` is only ever a proposal until you confirm it. */
export type AiToolRisk = 'read' | 'write';

export const AI_TOOL_ACTION_STATUSES = [
  'proposed',
  'confirmed',
  'executed',
  'failed',
  'rejected',
  'expired',
] as const;
export type AiToolActionStatus = (typeof AI_TOOL_ACTION_STATUSES)[number];

export const AI_TOOL_LIMITS = {
  /** Tool calls accepted from one answer; more are refused (`limit`). */
  proposalsPerTurn: 3,
  /** Tool calls accepted per user in a rolling 24 hours. */
  proposalsPerDay: 50,
  /** Minutes a proposal can be confirmed for. */
  expiryMinutes: 15,
  /** Characters of a stored preview line. */
  previewMaxLength: 300,
} as const;

export type AiToolResultType = 'task' | 'habit' | 'check_in' | 'planner_block';

/** Why a tool call was refused before anything was stored. */
export type AiToolRefusalReason = 'not_found' | 'not_allowed' | 'invalid' | 'unsupported' | 'limit';

export interface AiRefusedToolCall {
  tool: string;
  reason: AiToolRefusalReason;
}

/** One tool call of the coach and what became of it. */
export interface AiToolAction {
  id: string;
  conversationId: string;
  /** The assistant message that made the call. */
  messageId: string;
  tool: AiToolName;
  risk: AiToolRisk;
  status: AiToolActionStatus;
  /** The validated input the action runs with. */
  input: Record<string, unknown>;
  /** What the action does, in both app languages (Persian digits in `fa`). */
  preview: { en: string; fa: string };
  /** What an executed write created; `null` otherwise. */
  result: { type: AiToolResultType; id: string } | null;
  /** Machine-readable cause of `failed` (e.g. `not_found`, `source_disabled`, `invalid_input`). */
  errorCode: string | null;
  /** Result of a read-only tool, only in the answer that ran it (never stored). */
  data?: unknown;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
}

export interface AiToolActionList {
  items: AiToolAction[];
}

/** One source's lines in the context preview ("what the coach sees"). */
export interface AiContextSection {
  source: AiContextSource;
  /** One line per item, exactly as sent (names, dates, counts; PII redacted). */
  lines: string[];
  /** Items dropped from this section to stay within the budget. */
  omitted: number;
}

/** Answer of `GET /ai/context-preview` (P7-03, ADR-0063 §4). */
export interface AiContextPreview {
  enabled: boolean;
  sources: AiContextSources;
  /** Local dates (`YYYY-MM-DD`) the context covers, inclusive. */
  window: { from: string; to: string };
  /** Enabled sources in send order (an enabled source with no data has no lines). */
  sections: AiContextSection[];
  /** The exact data block sent to the provider (delimited; never instructions). */
  text: string;
  estimatedTokens: number;
  budgetTokens: number;
  truncated: boolean;
}

/** `details` of 403 `AI_DISABLED`. */
export interface AiDisabledErrorDetails {
  reason: 'ai_disabled' | 'source_disabled';
}
