import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeAiAdapter } from './adapters/fake.js';
import { NoneAiAdapter } from './adapters/none.js';
import { AiError } from './errors.js';
import { createAiProvider, type AiPolicy } from './provider.js';
import { ManualClock, MemoryLogger, sequence } from './test-support.js';
import { defineTool } from './tools.js';
import type { AiAdapter, AiAdapterResponse, AiMessage } from './types.js';

/**
 * The adapter contract (ADR-0061 §7): one suite every adapter must pass, run here against the
 * deterministic `fake` and the disabled `none`. A future vendor adapter is added to `ADAPTERS`
 * with its HTTP layer mocked (no network in tests). An enabled adapter must answer chat,
 * structured and tool requests with typed metadata; a disabled one must fail every call with a
 * non-retryable `AI_UNAVAILABLE` without retrying.
 */
const SENTINEL = 'sk-test-SENTINEL-never-leaks-0123456789';
const PROMPT = 'My private note: I skipped the gym three times.';
const messages: AiMessage[] = [
  { role: 'system', content: 'You are a coach.' },
  { role: 'user', content: PROMPT },
];

const planSchema = z.strictObject({
  title: z.string().min(3),
  minutes: z.number().int().min(5).max(120),
  days: z.array(z.enum(['mon', 'tue', 'wed'])).min(1),
});

const suggestHabit = defineTool({
  name: 'suggest_habit',
  description: 'Suggest one new habit.',
  args: z.strictObject({ name: z.string().min(1), perWeek: z.number().int().min(1).max(7) }),
});

interface ContractCase {
  readonly name: string;
  readonly make: (replies?: ConstructorParameters<typeof FakeAiAdapter>[0]) => AiAdapter;
  readonly enabled: boolean;
}

const ADAPTERS: ContractCase[] = [
  { name: 'fake', make: (o) => new FakeAiAdapter({ record: true, ...o }), enabled: true },
  { name: 'none', make: () => new NoneAiAdapter(), enabled: false },
];

function build(adapter: AiAdapter, policy: Partial<AiPolicy> = {}) {
  const clock = new ManualClock();
  const logger = new MemoryLogger();
  const provider = createAiProvider(
    adapter,
    { policy: { maxRetries: 2, timeoutMs: 1_000, ...policy } },
    { clock, logger, random: sequence(0.5) },
  );
  return { provider, clock, logger };
}

async function failure(promise: Promise<unknown>): Promise<AiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AiError);
    return error as AiError;
  }
  throw new Error('expected the call to fail');
}

describe.each(ADAPTERS)('AI adapter contract: $name', ({ make, enabled, name }) => {
  it('identifies itself and reports whether it is enabled', () => {
    const { provider } = build(make());
    expect(provider.name).toBe(name);
    expect(provider.enabled).toBe(enabled);
    expect(provider.model === null).toBe(!enabled);
  });

  if (enabled) {
    it('chat answers with text and complete metadata', async () => {
      const { provider } = build(make());
      const result = await provider.chat(messages, { purpose: 'contract.chat' });
      expect(result.text.length).toBeGreaterThan(0);
      expect(result).toMatchObject({ provider: name, finishReason: 'stop', attempts: 1 });
      expect(result.model).toBeTruthy();
      expect(result.toolCalls).toEqual([]);
      expect(result.usage.totalTokens).toBe(result.usage.inputTokens + result.usage.outputTokens);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('structured output is validated against the Zod schema', async () => {
      const { provider } = build(make());
      const result = await provider.structured(messages, planSchema, { schemaName: 'plan' });
      expect(planSchema.parse(result.data)).toEqual(result.data);
    });

    it('structured output that does not match the schema → AI_INVALID_OUTPUT (no values in it)', async () => {
      const { provider } = build(make({ replies: [{ text: '{"title":"x","minutes":999}' }] }));
      const error = await failure(
        provider.structured(messages, planSchema, { schemaName: 'plan' }),
      );
      expect(error.code).toBe('AI_INVALID_OUTPUT');
      expect(error.retryable).toBe(false);
      expect(error.details).toMatchObject({ reason: 'schema_mismatch', schema: 'plan' });
      expect(JSON.stringify(error)).not.toContain('999');
    });

    it('tool calls come back validated and typed', async () => {
      const { provider } = build(
        make({
          replies: [
            {
              toolCalls: [
                { id: 'c1', name: 'suggest_habit', arguments: '{"name":"Walk","perWeek":3}' },
              ],
            },
          ],
        }),
      );
      const result = await provider.chat(messages, { tools: [suggestHabit] as const });
      expect(result.finishReason).toBe('tool_calls');
      expect(result.toolCalls).toEqual([
        { id: 'c1', name: 'suggest_habit', args: { name: 'Walk', perWeek: 3 } },
      ]);
    });
  } else {
    for (const call of ['chat', 'structured'] as const) {
      it(`${call} fails at once with a non-retryable AI_UNAVAILABLE`, async () => {
        const { provider, clock } = build(make());
        const error = await failure(
          call === 'chat'
            ? provider.chat(messages)
            : provider.structured(messages, planSchema, { schemaName: 'plan' }),
        );
        expect(error).toMatchObject({ code: 'AI_UNAVAILABLE', retryable: false, provider: name });
        expect(clock.sleeps).toEqual([]);
      });
    }

    it('the adapter itself also refuses (a direct call cannot bypass the switch)', async () => {
      const adapter = make();
      await expect(
        adapter.generate({ model: 'x', messages }, { signal: new AbortController().signal }),
      ).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    });
  }

  it('never logs prompt text, output or keys', async () => {
    const { provider, logger } = build(make());
    await provider.chat(messages, { purpose: 'contract.redaction' }).catch(() => undefined);
    const logged = JSON.stringify(logger.events);
    expect(logged).not.toContain('gym');
    expect(logged).not.toContain(SENTINEL);
  });
});

describe('call policy (on the scripted fake)', () => {
  const ok: Partial<AiAdapterResponse> = { text: 'done' };
  const transient = () => new AiError('AI_PROVIDER_ERROR', { retryable: true });

  it('retries transient errors with exponential backoff and equal jitter', async () => {
    const fake = new FakeAiAdapter({
      replies: [transient(), new AiError('AI_RATE_LIMITED'), ok],
    });
    const { provider, clock, logger } = build(fake, { baseDelayMs: 100, maxDelayMs: 10_000 });
    const result = await provider.chat(messages);
    expect(result.text).toBe('done');
    expect(result.attempts).toBe(3);
    // random 0.5 → step/2 + 0.5 × step/2: 75 (step 100), 150 (step 200).
    expect(clock.sleeps).toEqual([75, 150]);
    expect(logger.events.map((e) => [e.attempt, e.outcome, e.code ?? null])).toEqual([
      [1, 'error', 'AI_PROVIDER_ERROR'],
      [2, 'error', 'AI_RATE_LIMITED'],
      [3, 'ok', null],
    ]);
  });

  it('caps the delay and honours a rate-limit hint', async () => {
    const fake = new FakeAiAdapter({
      replies: [new AiError('AI_RATE_LIMITED', { retryAfterMs: 2_500 }), transient(), ok],
    });
    const { provider, clock } = build(fake, { baseDelayMs: 1_000, maxDelayMs: 1_500 });
    await provider.chat(messages);
    expect(clock.sleeps).toEqual([2_500, 1_125]);
  });

  it('fails after maxRetries with the last error', async () => {
    const fake = new FakeAiAdapter({ replies: [transient(), transient(), transient(), ok] });
    const { provider, clock } = build(fake, { maxRetries: 2 });
    const error = await failure(provider.chat(messages));
    expect(error.code).toBe('AI_PROVIDER_ERROR');
    expect(clock.sleeps).toHaveLength(2);
  });

  it('a rate limit hint longer than 30 s fails instead of waiting', async () => {
    const fake = new FakeAiAdapter({
      replies: [new AiError('AI_RATE_LIMITED', { retryAfterMs: 60_000 }), ok],
    });
    const { provider, clock } = build(fake);
    expect((await failure(provider.chat(messages))).code).toBe('AI_RATE_LIMITED');
    expect(clock.sleeps).toEqual([]);
  });

  it.each([
    ['AI_CONTENT_BLOCKED', new AiError('AI_CONTENT_BLOCKED')],
    ['AI_PROVIDER_ERROR', new AiError('AI_PROVIDER_ERROR')],
    ['AI_UNAVAILABLE', new AiError('AI_UNAVAILABLE')],
  ])('does not retry %s', async (code, error) => {
    const fake = new FakeAiAdapter({ replies: [error, ok] });
    const { provider, clock } = build(fake);
    expect((await failure(provider.chat(messages))).code).toBe(code);
    expect(clock.sleeps).toEqual([]);
  });

  it('an unclassified adapter exception becomes AI_PROVIDER_ERROR without its message', async () => {
    const fake = new FakeAiAdapter({
      replies: [() => Promise.reject(new Error(`upstream said: ${PROMPT}`)), ok],
    });
    const { provider } = build(fake);
    const error = await failure(provider.chat(messages));
    expect(error).toMatchObject({ code: 'AI_PROVIDER_ERROR', retryable: false });
    expect(JSON.stringify(error) + error.message + inspect(error)).not.toContain('gym');
  });

  it('a content_filter finish reason → AI_CONTENT_BLOCKED', async () => {
    const fake = new FakeAiAdapter({ replies: [{ text: '', finishReason: 'content_filter' }] });
    const { provider } = build(fake);
    expect((await failure(provider.chat(messages))).code).toBe('AI_CONTENT_BLOCKED');
  });

  it('times out a hanging attempt (AbortSignal), then retries it', async () => {
    let seen: AbortSignal | undefined;
    const hang = (_r: unknown, signal: AbortSignal) => {
      seen = signal;
      return new Promise<AiAdapterResponse>(() => undefined); // ignores the signal on purpose
    };
    const fake = new FakeAiAdapter({ replies: [hang, ok] });
    const { provider, logger } = build(fake, { timeoutMs: 20 });
    const result = await provider.chat(messages);
    expect(result.attempts).toBe(2);
    expect(seen?.aborted).toBe(true);
    expect(logger.events[0]).toMatchObject({ outcome: 'error', code: 'AI_TIMEOUT' });
  });

  it('a timeout on every attempt → AI_TIMEOUT', async () => {
    const hang = () => new Promise<AiAdapterResponse>(() => undefined);
    const fake = new FakeAiAdapter({ replies: [hang, hang] });
    const { provider } = build(fake, { timeoutMs: 20, maxRetries: 1 });
    expect((await failure(provider.chat(messages))).code).toBe('AI_TIMEOUT');
  });

  it('the caller can abort: AI_ABORTED, no retry', async () => {
    const controller = new AbortController();
    const hang = () => {
      setTimeout(() => controller.abort(), 5);
      return new Promise<AiAdapterResponse>(() => undefined);
    };
    const fake = new FakeAiAdapter({ replies: [hang, ok] });
    const { provider, clock } = build(fake, { timeoutMs: 5_000 });
    const error = await failure(provider.chat(messages, { signal: controller.signal }));
    expect(error).toMatchObject({ code: 'AI_ABORTED', retryable: false });
    expect(clock.sleeps).toEqual([]);
  });

  it('an already-aborted signal sends nothing', async () => {
    const fake = new FakeAiAdapter({ record: true });
    const { provider } = build(fake);
    const error = await failure(provider.chat(messages, { signal: AbortSignal.abort() }));
    expect(error.code).toBe('AI_ABORTED');
    expect(fake.requests).toHaveLength(0);
  });

  it('repairs invalid structured output once, only when the policy allows it', async () => {
    const bad = { text: 'not json' };
    const good = { text: '{"title":"Walk","minutes":20,"days":["mon"]}' };
    const off = build(new FakeAiAdapter({ replies: [bad, good] }));
    const offError = await failure(
      off.provider.structured(messages, planSchema, { schemaName: 'plan' }),
    );
    expect(offError.details).toMatchObject({ reason: 'not_json' });

    const fake = new FakeAiAdapter({ replies: [bad, good], record: true });
    const on = build(fake, { repairInvalidOutput: true });
    const result = await on.provider.structured(messages, planSchema, { schemaName: 'plan' });
    expect(result.data.title).toBe('Walk');
    expect(result.attempts).toBe(2);
    expect(fake.requests[1]!.messages.at(-1)!.role).toBe('user');

    const twice = build(new FakeAiAdapter({ replies: [bad, bad, good] }), {
      repairInvalidOutput: true,
    });
    expect(
      (await failure(twice.provider.structured(messages, planSchema, { schemaName: 'plan' }))).code,
    ).toBe('AI_INVALID_OUTPUT');
  });

  it('sends the schema and tools as JSON Schema', async () => {
    const fake = new FakeAiAdapter({ record: true });
    const { provider } = build(fake);
    await provider.structured(messages, planSchema, { schemaName: 'plan' });
    await provider.chat(messages, { tools: [suggestHabit], toolChoice: 'auto' });
    expect(fake.requests[0]!.output).toMatchObject({
      name: 'plan',
      jsonSchema: { type: 'object' },
    });
    expect(fake.requests[1]!.tools![0]).toMatchObject({
      name: 'suggest_habit',
      parameters: { type: 'object', required: ['name', 'perWeek'] },
    });
    expect(fake.requests[1]!.toolChoice).toBe('auto');
  });

  it.each([
    ['an unknown tool', { id: 'c', name: 'delete_everything', arguments: '{}' }, 'unknown_tool'],
    [
      'non-JSON arguments',
      { id: 'c', name: 'suggest_habit', arguments: '{oops' },
      'tool_arguments_not_json',
    ],
    [
      'invalid arguments',
      { id: 'c', name: 'suggest_habit', arguments: '{"name":"Walk","perWeek":9}' },
      'tool_arguments_invalid',
    ],
  ])('rejects %s → AI_INVALID_OUTPUT', async (_label, call, reason) => {
    const fake = new FakeAiAdapter({ replies: [{ toolCalls: [call] }] });
    const { provider } = build(fake);
    const error = await failure(provider.chat(messages, { tools: [suggestHabit] }));
    expect(error.code).toBe('AI_INVALID_OUTPUT');
    expect(error.details).toMatchObject({ reason });
  });

  it('opens the circuit after repeated transient failures, then lets one trial through', async () => {
    const fake = new FakeAiAdapter({
      replies: [transient(), transient(), transient(), ok, ok],
    });
    const { provider, clock } = build(fake, {
      maxRetries: 0,
      breakerThreshold: 3,
      breakerCooldownMs: 10_000,
    });
    for (let i = 0; i < 3; i += 1) await failure(provider.chat(messages));
    const open = await failure(provider.chat(messages));
    expect(open).toMatchObject({ code: 'AI_UNAVAILABLE', details: { reason: 'circuit_open' } });
    clock.time += 10_000;
    expect((await provider.chat(messages)).text).toBe('done');
    expect((await provider.chat(messages)).text).toBe('done');
  });

  it('a call without any model → AI_UNAVAILABLE no_model', async () => {
    const adapter: AiAdapter = {
      name: 'fake',
      enabled: true,
      defaultModel: null,
      generate: () => Promise.reject(new Error('unreachable')),
    };
    const { provider } = build(adapter);
    expect((await failure(provider.chat(messages))).details).toMatchObject({ reason: 'no_model' });
  });

  it('AiError serialises metadata only', () => {
    const error = new AiError('AI_RATE_LIMITED', {
      provider: 'fake',
      retryAfterMs: 100,
      details: { status: 429 },
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: 'AiError',
      code: 'AI_RATE_LIMITED',
      message: 'The AI provider is rate limiting requests.',
      provider: 'fake',
      retryable: true,
      retryAfterMs: 100,
      details: { status: 429 },
    });
  });
});
