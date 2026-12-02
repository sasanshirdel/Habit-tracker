import type { z } from 'zod';
import { AiError, isAiError } from './errors.js';
import { AI_NAME_PATTERN, jsonSchemaOf, safeIssues, toolSpec, validateToolCalls } from './tools.js';
import type {
  AiAdapter,
  AiAdapterRequest,
  AiAdapterResponse,
  AiCallOptions,
  AiChatOptions,
  AiChatResult,
  AiLogger,
  AiMessage,
  AiProvider,
  AiStructuredOptions,
  AiStructuredResult,
  AiTool,
  AiToolCallOf,
  AiUsage,
} from './types.js';

/**
 * The shared call policy (ADR-0061 §3). Values come from config (`AI_TIMEOUT_MS`,
 * `AI_MAX_RETRIES`, `AI_REPAIR_INVALID_OUTPUT`); the rest are code defaults.
 */
export interface AiPolicy {
  /** Per-attempt timeout (milliseconds). */
  readonly timeoutMs: number;
  /** Retries after the first attempt, for transient errors only. */
  readonly maxRetries: number;
  /** Backoff before retry n (1-based) is `min(maxDelayMs, baseDelayMs × 2^(n−1))` with jitter. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Structured output: one extra request asking the model to fix invalid JSON. Off by default. */
  readonly repairInvalidOutput: boolean;
  /** Consecutive transient failures that open the circuit; 0 disables the breaker. */
  readonly breakerThreshold: number;
  /** How long an open circuit fails fast before one trial request is let through. */
  readonly breakerCooldownMs: number;
}

export const DEFAULT_AI_POLICY: AiPolicy = {
  timeoutMs: 30_000,
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  repairInvalidOutput: false,
  breakerThreshold: 5,
  breakerCooldownMs: 30_000,
};

/** Longest provider `retry-after` honoured; a longer hint fails the call instead of waiting. */
const MAX_RETRY_AFTER_MS = 30_000;

/** Time and randomness are injected so retries, backoff and the breaker test deterministically. */
export interface AiClock {
  now(): number;
  /** Resolves after `ms`, or rejects as soon as `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: AiClock = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export interface AiProviderDeps {
  readonly clock?: AiClock;
  /** Uniform in [0, 1): the jitter source. */
  readonly random?: () => number;
  readonly logger?: AiLogger;
}

export const REPAIR_INSTRUCTION =
  'Your previous reply did not match the required JSON schema. Reply again with only a JSON value ' +
  'that matches the schema exactly, without any other text.';

/**
 * Retry delay with "equal jitter": half of the exponential step is fixed, half random, so retries
 * of many callers spread out but never collapse to zero. A rate-limit hint raises the floor.
 */
export function backoffDelay(
  retry: number,
  policy: Pick<AiPolicy, 'baseDelayMs' | 'maxDelayMs'>,
  random: () => number,
  retryAfterMs?: number,
): number {
  const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  const jittered = Math.round(step / 2 + random() * (step / 2));
  return retryAfterMs === undefined ? jittered : Math.max(jittered, retryAfterMs);
}

class CircuitBreaker {
  #failures = 0;
  #openedAt: number | null = null;

  constructor(
    private readonly policy: AiPolicy,
    private readonly clock: AiClock,
    private readonly provider: string,
  ) {}

  /** Throws `AI_UNAVAILABLE` while open; after the cool-down one trial goes through (half-open). */
  check(): void {
    if (this.policy.breakerThreshold === 0 || this.#openedAt === null) return;
    if (this.clock.now() - this.#openedAt < this.policy.breakerCooldownMs) {
      throw new AiError('AI_UNAVAILABLE', {
        provider: this.provider,
        details: { reason: 'circuit_open' },
      });
    }
    this.#openedAt = null; // half-open: the next result decides
    this.#failures = this.policy.breakerThreshold - 1;
  }

  success(): void {
    this.#failures = 0;
    this.#openedAt = null;
  }

  transientFailure(): void {
    if (this.policy.breakerThreshold === 0) return;
    this.#failures += 1;
    if (this.#failures >= this.policy.breakerThreshold) this.#openedAt = this.clock.now();
  }
}

function abortError(provider: string): AiError {
  return new AiError('AI_ABORTED', { provider, retryable: false });
}

/** Rejects as soon as `signal` aborts, even if the adapter ignores the signal. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function addUsage(a: AiUsage, b: AiUsage): AiUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

interface Attempted {
  readonly response: AiAdapterResponse;
  readonly attempts: number;
}

/**
 * Wraps an adapter with the shared policy. The result is the {@link AiProvider} the server uses;
 * nothing else talks to an adapter directly.
 */
export function createAiProvider(
  adapter: AiAdapter,
  config: { model?: string | null; policy?: Partial<AiPolicy> } = {},
  deps: AiProviderDeps = {},
): AiProvider {
  const policy: AiPolicy = { ...DEFAULT_AI_POLICY, ...config.policy };
  const clock = deps.clock ?? systemClock;
  const random = deps.random ?? Math.random;
  const logger = deps.logger;
  const provider = adapter.name;
  const defaultModel = config.model ?? adapter.defaultModel;
  const breaker = new CircuitBreaker(policy, clock, provider);

  function classify(error: unknown, caller: AbortSignal | undefined, timeout: AbortSignal) {
    if (caller?.aborted) return abortError(provider);
    if (timeout.aborted) return new AiError('AI_TIMEOUT', { provider });
    if (isAiError(error)) return error;
    // Unclassified adapter failure (a bug or an unexpected response): not retried, and the
    // original error is dropped because its message may quote the provider's response.
    return new AiError('AI_PROVIDER_ERROR', {
      provider,
      retryable: false,
      details: { reason: 'unclassified' },
    });
  }

  async function send(request: AiAdapterRequest, options: AiCallOptions): Promise<Attempted> {
    const caller = options.signal;
    const timeoutMs = options.timeoutMs ?? policy.timeoutMs;
    for (let attempt = 1; ; attempt += 1) {
      if (caller?.aborted) throw abortError(provider);
      breaker.check();
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
      const started = clock.now();
      try {
        const response = await raceAbort(adapter.generate(request, { signal }), signal);
        breaker.success();
        logger?.call({
          provider,
          model: response.model,
          purpose: options.purpose,
          attempt,
          outcome: 'ok',
          latencyMs: Math.round(clock.now() - started),
          usage: response.usage,
        });
        if (response.finishReason === 'content_filter') {
          throw new AiError('AI_CONTENT_BLOCKED', { provider, details: { reason: 'output' } });
        }
        return { response, attempts: attempt };
      } catch (raw) {
        if (isAiError(raw) && raw.code === 'AI_CONTENT_BLOCKED') throw raw;
        const error = classify(raw, caller, timeout);
        const tooLongHint = (error.retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS;
        const retry = error.retryable && !tooLongHint && attempt <= policy.maxRetries;
        if (error.retryable) breaker.transientFailure();
        const retryInMs = retry
          ? backoffDelay(attempt, policy, random, error.retryAfterMs)
          : undefined;
        logger?.call({
          provider,
          model: request.model,
          purpose: options.purpose,
          attempt,
          outcome: 'error',
          code: error.code,
          latencyMs: Math.round(clock.now() - started),
          ...(retryInMs === undefined ? {} : { retryInMs }),
        });
        if (retryInMs === undefined) throw error;
        try {
          await clock.sleep(retryInMs, caller);
        } catch {
          throw abortError(provider);
        }
      }
    }
  }

  function baseRequest(messages: readonly AiMessage[], options: AiCallOptions): AiAdapterRequest {
    const model = options.model ?? defaultModel;
    if (!model) throw new AiError('AI_UNAVAILABLE', { provider, details: { reason: 'no_model' } });
    return {
      model,
      messages,
      ...(options.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: options.maxOutputTokens }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    };
  }

  async function chat<T extends readonly AiTool[] = readonly []>(
    messages: readonly AiMessage[],
    options: AiChatOptions<T> = {},
  ): Promise<AiChatResult<AiToolCallOf<T>>> {
    const started = clock.now();
    const tools: readonly AiTool[] = options.tools ?? [];
    if (!adapter.enabled) {
      throw new AiError('AI_UNAVAILABLE', { provider, details: { reason: 'disabled' } });
    }
    const request: AiAdapterRequest = {
      ...baseRequest(messages, options),
      ...(tools.length ? { tools: tools.map(toolSpec) } : {}),
      ...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
    };
    const { response, attempts } = await send(request, options);
    const toolCalls = validateToolCalls(provider, tools, response.toolCalls);
    return {
      provider,
      model: response.model,
      finishReason: response.finishReason,
      usage: response.usage,
      latencyMs: Math.round(clock.now() - started),
      attempts,
      text: response.text,
      toolCalls: toolCalls as AiToolCallOf<T>[],
    };
  }

  async function structured<S extends z.ZodType>(
    messages: readonly AiMessage[],
    schema: S,
    options: AiStructuredOptions,
  ): Promise<AiStructuredResult<z.output<S>>> {
    const started = clock.now();
    if (!AI_NAME_PATTERN.test(options.schemaName)) {
      throw new TypeError(`Invalid AI output schema name "${options.schemaName}".`);
    }
    if (!adapter.enabled) {
      throw new AiError('AI_UNAVAILABLE', { provider, details: { reason: 'disabled' } });
    }
    const output = { name: options.schemaName, jsonSchema: jsonSchemaOf(schema) };
    let conversation = messages;
    let usage: AiUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let attempts = 0;
    for (let round = 0; ; round += 1) {
      const sent = await send({ ...baseRequest(conversation, options), output }, options);
      usage = addUsage(usage, sent.response.usage);
      attempts += sent.attempts;
      const text = sent.response.text;
      let raw: unknown;
      let invalid: AiError | null = null;
      try {
        raw = JSON.parse(text);
      } catch {
        invalid = new AiError('AI_INVALID_OUTPUT', {
          provider,
          details: { reason: 'not_json', schema: options.schemaName },
        });
      }
      if (!invalid) {
        const parsed = schema.safeParse(raw);
        if (parsed.success) {
          return {
            provider,
            model: sent.response.model,
            finishReason: sent.response.finishReason,
            usage,
            latencyMs: Math.round(clock.now() - started),
            attempts,
            data: parsed.data as z.output<S>,
          };
        }
        invalid = new AiError('AI_INVALID_OUTPUT', {
          provider,
          details: {
            reason: 'schema_mismatch',
            schema: options.schemaName,
            issues: safeIssues(parsed.error),
          },
        });
      }
      if (!policy.repairInvalidOutput || round >= 1) throw invalid;
      conversation = [
        ...messages,
        { role: 'assistant', content: text },
        { role: 'user', content: REPAIR_INSTRUCTION },
      ];
    }
  }

  return {
    name: provider,
    enabled: adapter.enabled,
    model: adapter.enabled ? defaultModel : null,
    chat,
    structured,
  };
}
