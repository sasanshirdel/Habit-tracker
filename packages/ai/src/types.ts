import type { z } from 'zod';

/**
 * Provider-agnostic request and result types (ADR-0061 §2). Two layers:
 *
 * - an **adapter** ({@link AiAdapter}) speaks to one provider and does one thing — send a request,
 *   return the raw answer or throw a typed `AiError`;
 * - the **provider** ({@link AiProvider}) the rest of the server uses wraps any adapter with the
 *   shared policy: timeouts, retries with backoff and jitter, a circuit breaker, structured-output
 *   and tool-call validation, metadata and redacted logging (`createAiProvider`).
 */

export type AiMessage =
  | { readonly role: 'system' | 'user'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly AiRawToolCall[];
    }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

/** A tool call as a provider returns it: arguments are an unvalidated JSON string. */
export interface AiRawToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export type AiFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter';

/** A tool definition as sent to a provider (JSON Schema of the arguments). */
export interface AiToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export type AiToolChoice = 'auto' | 'none' | 'required' | { readonly name: string };

export interface AiAdapterRequest {
  readonly model: string;
  readonly messages: readonly AiMessage[];
  readonly tools?: readonly AiToolSpec[];
  readonly toolChoice?: AiToolChoice;
  /** Structured output: the provider is asked for JSON matching this schema. */
  readonly output?: {
    readonly name: string;
    readonly jsonSchema: Readonly<Record<string, unknown>>;
  };
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
}

export interface AiAdapterResponse {
  readonly text: string;
  readonly toolCalls: readonly AiRawToolCall[];
  readonly finishReason: AiFinishReason;
  readonly usage: AiUsage;
  /** The model that actually answered (may differ from the requested alias). */
  readonly model: string;
}

/** One provider. Implementations must honour `signal` and throw only `AiError`s they classify. */
export interface AiAdapter {
  /** Stable id used in config and logs (`fake`, `none`, later a vendor id). */
  readonly name: string;
  /** False for the disabled provider: every call fails with `AI_UNAVAILABLE`. */
  readonly enabled: boolean;
  /** Model used when the caller and the config name none; `null` when the adapter has none. */
  readonly defaultModel: string | null;
  generate(
    request: AiAdapterRequest,
    context: { readonly signal: AbortSignal },
  ): Promise<AiAdapterResponse>;
}

/** A tool the model may call. `args` validates (and types) the arguments of each returned call. */
export interface AiTool<N extends string = string, S extends z.ZodType = z.ZodType> {
  readonly name: N;
  readonly description: string;
  readonly args: S;
}

export interface AiToolCall<N extends string = string, A = unknown> {
  readonly id: string;
  readonly name: N;
  readonly args: A;
}

/** The validated call type for a list of tools (a union discriminated by `name`). */
export type AiToolCallOf<T extends readonly AiTool[]> = {
  [K in keyof T]: T[K] extends AiTool<infer N, infer S> ? AiToolCall<N, z.output<S>> : never;
}[number];

export interface AiCallOptions {
  /** Cancels the whole call (all attempts and backoff waits) → `AI_ABORTED`. */
  readonly signal?: AbortSignal;
  /** Overrides the configured model for this call. */
  readonly model?: string;
  /** Per-attempt timeout; defaults to the configured `AI_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  /** A short, non-sensitive label for logs and later usage tracking (e.g. `coach.chat`). */
  readonly purpose?: string;
}

export interface AiChatOptions<
  T extends readonly AiTool[] = readonly AiTool[],
> extends AiCallOptions {
  readonly tools?: T;
  readonly toolChoice?: AiToolChoice;
}

export interface AiStructuredOptions extends AiCallOptions {
  /** Name of the output schema sent to the provider (letters, digits, `_`, `-`). */
  readonly schemaName: string;
}

/** Metadata every successful call returns (input for P7-02 usage and cost tracking). */
export interface AiResultMeta {
  readonly provider: string;
  readonly model: string;
  readonly finishReason: AiFinishReason;
  readonly usage: AiUsage;
  /** Wall time of the whole call, retries and backoff included (milliseconds). */
  readonly latencyMs: number;
  /** Provider requests made (1 + retries + a repair request, if any). */
  readonly attempts: number;
}

export interface AiChatResult<C = AiToolCall> extends AiResultMeta {
  readonly text: string;
  readonly toolCalls: readonly C[];
}

export interface AiStructuredResult<T> extends AiResultMeta {
  readonly data: T;
}

/** What the server uses. Built from an adapter by `createAiProvider` / the config registry. */
export interface AiProvider {
  readonly name: string;
  readonly enabled: boolean;
  /** The configured default model, or `null` when the provider has none (disabled). */
  readonly model: string | null;
  chat<T extends readonly AiTool[] = readonly []>(
    messages: readonly AiMessage[],
    options?: AiChatOptions<T>,
  ): Promise<AiChatResult<AiToolCallOf<T>>>;
  structured<S extends z.ZodType>(
    messages: readonly AiMessage[],
    schema: S,
    options: AiStructuredOptions,
  ): Promise<AiStructuredResult<z.output<S>>>;
}

/** One line per provider request. Metadata only: no prompt, output, arguments or key. */
export interface AiCallEvent {
  readonly provider: string;
  readonly model: string;
  readonly purpose: string | undefined;
  readonly attempt: number;
  readonly outcome: 'ok' | 'error';
  readonly code?: string;
  readonly latencyMs: number;
  readonly usage?: AiUsage;
  /** Backoff before the next attempt, when one follows. */
  readonly retryInMs?: number;
}

export interface AiLogger {
  call(event: AiCallEvent): void;
}
