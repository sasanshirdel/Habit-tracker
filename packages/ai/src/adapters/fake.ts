import { AiError } from '../errors.js';
import type {
  AiAdapter,
  AiAdapterRequest,
  AiAdapterResponse,
  AiRawToolCall,
  AiUsage,
} from '../types.js';

/**
 * `AI_PROVIDER=fake` — a deterministic, in-process provider (ADR-0061 §4): the default in
 * development, tests and CI. It never touches the network. Without a script it answers:
 *
 * - plain chat: a fixed sentence that states only the size of the last user message (it never
 *   echoes content, so nothing a user typed reaches a log through it);
 * - coach chat (P7-03, ADR-0063 — a request carrying `<user-data source="…">` blocks): a short,
 *   deterministic coaching reply naming only which data sources it received (identifiers from a
 *   fixed pattern, never the data itself), so tests can assert what the context contained;
 * - tool triggers (P7-04, ADR-0064 — only when the request offers tools): each line of the last
 *   user message that matches a fixed test phrase ({@link fakeToolCallsFor}) becomes a call of an
 *   offered tool, so tests can drive the confirmation workflow without a real model;
 * - structured output: a deterministic sample value built from the requested JSON Schema — except
 *   the planning schemas of P7-06 (ADR-0066): `goal_breakdown` answers a fixed, valid three-step
 *   breakdown ({@link fakeGoalBreakdown}) and `weekly_plan` explains every `- [bN]` candidate line
 *   of the request ({@link fakeWeeklyPlan}); a request containing {@link FAKE_INVALID_OUTPUT_MARKER}
 *   (e.g. in a goal title) gets non-JSON, so tests can drive the `AI_INVALID_OUTPUT` path;
 * - token usage: ⌈characters ÷ 4⌉ of the input and of the output.
 *
 * Tests script exact replies (text, tool calls, finish reasons, errors, delays) with `replies`;
 * each request consumes the next one, then the default behaviour resumes.
 */
export const FAKE_MODEL = 'fake-1';

export type FakeReply =
  | Partial<AiAdapterResponse>
  | AiError
  | ((request: AiAdapterRequest, signal: AbortSignal) => Promise<AiAdapterResponse>);

export interface FakeAiAdapterOptions {
  readonly model?: string;
  readonly replies?: readonly FakeReply[];
  /** Keep every request in `requests` (tests only; off by default so dev memory stays clean). */
  readonly record?: boolean;
}

const tokens = (chars: number) => Math.ceil(chars / 4);

function usageOf(request: AiAdapterRequest, output: string): AiUsage {
  const input = request.messages.reduce((n, m) => n + m.content.length, 0);
  const inputTokens = tokens(input);
  const outputTokens = tokens(output.length);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

type JsonSchema = Readonly<Record<string, unknown>>;

/** A deterministic value that satisfies the common JSON Schema keywords Zod emits. */
export function sampleFromJsonSchema(schema: JsonSchema, depth = 0): unknown {
  if (depth > 8) return null;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const variants = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined;
  if (Array.isArray(variants) && variants.length)
    return sampleFromJsonSchema(variants[0]!, depth + 1);
  if (Array.isArray(schema.allOf) && schema.allOf.length)
    return sampleFromJsonSchema(schema.allOf[0] as JsonSchema, depth + 1);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'object': {
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(properties)) {
        out[key] = sampleFromJsonSchema(value, depth + 1);
      }
      return out;
    }
    case 'array': {
      const min = typeof schema.minItems === 'number' ? schema.minItems : 0;
      const items = (schema.items ?? {}) as JsonSchema;
      return Array.from({ length: min }, () => sampleFromJsonSchema(items, depth + 1));
    }
    case 'string': {
      if (schema.format === 'date') return '2026-01-01';
      if (schema.format === 'date-time') return '2026-01-01T00:00:00.000Z';
      if (schema.format === 'uuid') return '00000000-0000-7000-8000-000000000000';
      if (schema.format === 'email') return 'fake@example.test';
      const min = typeof schema.minLength === 'number' ? schema.minLength : 0;
      return 'fake'.padEnd(Math.max(min, 4), 'x').slice(0, Math.max(min, 4));
    }
    case 'integer':
    case 'number': {
      if (typeof schema.minimum === 'number') return Math.ceil(schema.minimum);
      if (typeof schema.exclusiveMinimum === 'number')
        return Math.floor(schema.exclusiveMinimum) + 1;
      if (typeof schema.maximum === 'number' && schema.maximum < 0)
        return Math.floor(schema.maximum);
      return 0;
    }
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return null;
  }
}

export class FakeAiAdapter implements AiAdapter {
  readonly name = 'fake';
  readonly enabled = true;
  readonly defaultModel: string;
  readonly requests: AiAdapterRequest[] = [];
  readonly #replies: FakeReply[];
  readonly #record: boolean;

  constructor(options: FakeAiAdapterOptions = {}) {
    this.defaultModel = options.model ?? FAKE_MODEL;
    this.#replies = [...(options.replies ?? [])];
    this.#record = options.record ?? false;
  }

  /** Queues more scripted replies. */
  script(...replies: FakeReply[]): this {
    this.#replies.push(...replies);
    return this;
  }

  async generate(
    request: AiAdapterRequest,
    { signal }: { signal: AbortSignal },
  ): Promise<AiAdapterResponse> {
    if (this.#record) this.requests.push(request);
    if (signal.aborted) throw signal.reason;
    const next = this.#replies.shift();
    if (next instanceof AiError) throw next;
    if (typeof next === 'function') return next(request, signal);
    const base = this.#default(request);
    if (!next) return base;
    const text = next.text ?? base.text;
    const toolCalls: readonly AiRawToolCall[] = next.toolCalls ?? [];
    return {
      text,
      toolCalls,
      finishReason: next.finishReason ?? (toolCalls.length ? 'tool_calls' : 'stop'),
      usage: next.usage ?? usageOf(request, text),
      model: next.model ?? request.model,
    };
  }

  #default(request: AiAdapterRequest): AiAdapterResponse {
    let text: string;
    if (request.output) {
      text = fakeStructuredText(request);
    } else {
      const last = [...request.messages].reverse().find((m) => m.role === 'user');
      const size = last?.content.length ?? 0;
      const offered = (request.tools ?? []).map((tool) => tool.name);
      const toolCalls = offered.length ? fakeToolCallsFor(last?.content ?? '', offered) : [];
      if (toolCalls.length) {
        const proposal = `I prepared ${toolCalls.length} step(s) for you to review.`;
        return {
          text: proposal,
          toolCalls,
          finishReason: 'tool_calls',
          usage: usageOf(request, proposal),
          model: request.model,
        };
      }
      const sources = coachSources(request);
      text = sources
        ? fakeCoachReply(size, sources)
        : `Fake reply to a message of ${size} characters.`;
    }
    return {
      text,
      toolCalls: [],
      finishReason: 'stop',
      usage: usageOf(request, text),
      model: request.model,
    };
  }
}

const DATA_BLOCK = /<user-data source="([a-zA-Z]{1,32})"[^>\n]*>/g;

/** The data-source ids of a coach request's `<user-data>` blocks, or `null` when it has none. */
function coachSources(request: AiAdapterRequest): string[] | null {
  let found = false;
  const sources: string[] = [];
  for (const message of request.messages) {
    if (message.role !== 'system') continue;
    for (const match of message.content.matchAll(DATA_BLOCK)) {
      found = true;
      if (match[1] !== 'none' && !sources.includes(match[1]!)) sources.push(match[1]!);
    }
  }
  return found ? sources : null;
}

/** Deterministic coach answer: sensible, short, and free of any user content. */
export function fakeCoachReply(messageChars: number, sources: readonly string[]): string {
  const seen = sources.length
    ? `I looked at: ${sources.join(', ')}.`
    : 'You have not shared any data with me, so this is general advice.';
  return (
    `Thanks for your message (${messageChars} characters). ${seen} ` +
    'Pick one small step you can finish today, and check it off when it is done.'
  );
}

const UUID_TEXT = '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})';

/**
 * Test phrases of the fake provider (one per line, English or Persian) and the tool call each
 * becomes. Arguments come straight from the phrase, so tests can also feed invalid or foreign ids.
 */
const FAKE_TOOL_TRIGGERS: readonly {
  pattern: RegExp;
  tool: string;
  args: (m: RegExpMatchArray) => Record<string, unknown>;
}[] = [
  {
    pattern: /^(?:create task|کار بساز):\s*(.+)$/iu,
    tool: 'create_task',
    args: (m) => ({ title: m[1]!.trim() }),
  },
  {
    pattern: /^(?:create habit|عادت بساز):\s*(.+)$/iu,
    tool: 'create_habit',
    args: (m) => ({ name: m[1]!.trim() }),
  },
  {
    pattern: new RegExp(
      `^(?:log habit|ثبت عادت)\\s+${UUID_TEXT}(?:\\s+(\\d{4}-\\d{2}-\\d{2}))?$`,
      'iu',
    ),
    tool: 'log_habit_check_in',
    args: (m) => ({ habitId: m[1]!, ...(m[2] ? { date: m[2] } : {}) }),
  },
  {
    pattern:
      /^(?:plan focus|برنامه تمرکز)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})-(\d{2}:\d{2})\s+(.+)$/iu,
    tool: 'schedule_planner_block',
    args: (m) => ({ date: m[1]!, start: m[2]!, end: m[3]!, kind: 'focus', title: m[4]!.trim() }),
  },
  {
    pattern: new RegExp(`^(?:goal progress|پیشرفت هدف)\\s+${UUID_TEXT}$`, 'iu'),
    tool: 'get_goal_progress',
    args: (m) => ({ goalId: m[1]! }),
  },
  {
    pattern: /^(?:list today|کارهای امروز)$/iu,
    tool: 'list_today_tasks',
    args: () => ({}),
  },
];

/** The deterministic tool calls for `content` (offered tools only; ids `fake-call-<n>`). */
export function fakeToolCallsFor(content: string, offered: readonly string[]): AiRawToolCall[] {
  const calls: AiRawToolCall[] = [];
  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    for (const trigger of FAKE_TOOL_TRIGGERS) {
      const match = text.match(trigger.pattern);
      if (!match || !offered.includes(trigger.tool)) continue;
      calls.push({
        id: `fake-call-${calls.length + 1}`,
        name: trigger.tool,
        arguments: JSON.stringify(trigger.args(match)),
      });
      break;
    }
  }
  return calls;
}

/** A request containing this text gets a non-JSON structured answer (tests of `AI_INVALID_OUTPUT`). */
export const FAKE_INVALID_OUTPUT_MARKER = '[fake:invalid-output]';

const PERSIAN = /[\u0600-\u06ff]/u;

function fakeStructuredText(request: AiAdapterRequest): string {
  const output = request.output!;
  if (request.messages.some((m) => m.content.includes(FAKE_INVALID_OUTPUT_MARKER))) {
    return 'not json';
  }
  const fa = request.messages.some((m) => m.role === 'system' && PERSIAN.test(m.content));
  if (output.name === 'goal_breakdown') return JSON.stringify(fakeGoalBreakdown(fa));
  if (output.name === 'weekly_plan') return JSON.stringify(fakeWeeklyPlan(request, fa));
  return JSON.stringify(sampleFromJsonSchema(output.jsonSchema));
}

/**
 * The fake answer of `goal_breakdown` (P7-06): three milestones with one or two tasks each. The
 * last milestone and its task carry a far-future date, so the server's date clamping is always
 * exercised. Never derived from user content.
 */
export function fakeGoalBreakdown(fa = false) {
  const t = (en: string, persian: string) => (fa ? persian : en);
  return {
    milestones: [
      {
        title: t('Get started', 'شروع کار'),
        targetDate: null,
        tasks: [
          {
            title: t('Write down the first step', 'نوشتن اولین قدم'),
            estimateMinutes: 30,
            dueDate: null,
            quadrant: 'do',
          },
          {
            title: t('Block time for it this week', 'کنار گذاشتن زمان در این هفته'),
            estimateMinutes: 15,
            dueDate: null,
            quadrant: 'schedule',
          },
        ],
      },
      {
        title: t('Build momentum', 'ساختن شتاب'),
        targetDate: null,
        tasks: [
          {
            title: t('Do one focused work session', 'یک جلسهٔ کار متمرکز'),
            estimateMinutes: 45,
            dueDate: null,
            quadrant: 'schedule',
          },
        ],
      },
      {
        title: t('Finish strong', 'پایان قوی'),
        targetDate: '2999-12-31',
        tasks: [
          {
            title: t('Review progress and adjust', 'مرور پیشرفت و اصلاح برنامه'),
            estimateMinutes: 30,
            dueDate: '2999-12-31',
            quadrant: null,
          },
        ],
      },
    ],
  };
}

const CANDIDATE = /^- \[(b[1-9]\d?)\]/gmu;

/** The fake answer of `weekly_plan` (P7-06): every candidate key of the request, in order. */
export function fakeWeeklyPlan(request: AiAdapterRequest, fa = false) {
  const keys: string[] = [];
  for (const message of request.messages) {
    for (const match of message.content.matchAll(CANDIDATE)) {
      if (!keys.includes(match[1]!)) keys.push(match[1]!);
    }
  }
  const rationale = fa
    ? 'در وقت آزاد شما جا می‌شود و این کار را پیش از موعدش جلو می‌برد.'
    : 'Fits your free time and moves this task forward before it is due.';
  return { blocks: keys.map((key) => ({ key, rationale })) };
}
