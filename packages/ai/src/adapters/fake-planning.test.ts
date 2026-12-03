import { describe, expect, it } from 'vitest';
import type { AiAdapterRequest } from '../types.js';
import { FAKE_INVALID_OUTPUT_MARKER, FakeAiAdapter } from './fake.js';

const signal = new AbortController().signal;
const request = (name: string, user: string, system = 'You plan.'): AiAdapterRequest => ({
  model: 'fake-1',
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ],
  output: { name, jsonSchema: { type: 'object' } },
});

describe('fake adapter planning answers (P7-06)', () => {
  it('answers a fixed three-milestone breakdown, in Persian for a Persian system prompt', async () => {
    const fake = new FakeAiAdapter();
    const en = JSON.parse((await fake.generate(request('goal_breakdown', 'x'), { signal })).text);
    expect(en.milestones).toHaveLength(3);
    expect(en.milestones[0].title).toBe('Get started');
    expect(en.milestones[2].targetDate).toBe('2999-12-31');
    const fa = JSON.parse(
      (await fake.generate(request('goal_breakdown', 'x', 'شما برنامه‌ریز هستید.'), { signal }))
        .text,
    );
    expect(fa.milestones[0].title).toBe('شروع کار');
  });

  it('explains every candidate line of a weekly plan request, in order', async () => {
    const fake = new FakeAiAdapter();
    const answer = await fake.generate(
      request(
        'weekly_plan',
        '<user-data source="plan">\n- [b1] a\n- [b2] b\n- [b1] dup\n</user-data>',
      ),
      { signal },
    );
    const data = JSON.parse(answer.text);
    expect(data.blocks.map((b: { key: string }) => b.key)).toEqual(['b1', 'b2']);
    expect(data.blocks[0].rationale).toMatch(/free time/);
  });

  it('answers non-JSON when the request carries the invalid-output marker', async () => {
    const fake = new FakeAiAdapter();
    const answer = await fake.generate(
      request('goal_breakdown', `goal: ${FAKE_INVALID_OUTPUT_MARKER}`),
      { signal },
    );
    expect(answer.text).toBe('not json');
  });
});
