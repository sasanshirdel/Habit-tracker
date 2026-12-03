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
 * - structured output: a deterministic sample value built from the requested JSON Schema;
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
      text = JSON.stringify(sampleFromJsonSchema(request.output.jsonSchema));
    } else {
      const last = [...request.messages].reverse().find((m) => m.role === 'user');
      const size = last?.content.length ?? 0;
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
