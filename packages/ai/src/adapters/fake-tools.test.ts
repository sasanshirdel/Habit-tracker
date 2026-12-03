import { describe, expect, it } from 'vitest';
import { FakeAiAdapter, fakeToolCallsFor } from './fake.js';

const signal = new AbortController().signal;
const HABIT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ALL = [
  'create_task',
  'create_habit',
  'log_habit_check_in',
  'schedule_planner_block',
  'get_goal_progress',
  'list_today_tasks',
];

describe('fake adapter tool triggers (P7-04)', () => {
  it('turns test phrases (en and fa, one per line) into calls of offered tools', () => {
    const calls = fakeToolCallsFor(
      [
        'create task: Buy milk',
        'عادت بساز: پیاده‌روی',
        `log habit ${HABIT} 2026-12-01`,
        'plan focus 2026-12-05 09:00-10:30 Deep work',
        `goal progress ${HABIT}`,
        'کارهای امروز',
        'just chatting',
      ].join('\n'),
      ALL,
    );
    expect(calls.map((c) => [c.id, c.name, JSON.parse(c.arguments)])).toEqual([
      ['fake-call-1', 'create_task', { title: 'Buy milk' }],
      ['fake-call-2', 'create_habit', { name: 'پیاده‌روی' }],
      ['fake-call-3', 'log_habit_check_in', { habitId: HABIT, date: '2026-12-01' }],
      [
        'fake-call-4',
        'schedule_planner_block',
        { date: '2026-12-05', start: '09:00', end: '10:30', kind: 'focus', title: 'Deep work' },
      ],
      ['fake-call-5', 'get_goal_progress', { goalId: HABIT }],
      ['fake-call-6', 'list_today_tasks', {}],
    ]);
  });

  it('never calls a tool that was not offered', () => {
    expect(fakeToolCallsFor('create task: X\ncreate habit: Y', ['create_habit'])).toHaveLength(1);
    expect(fakeToolCallsFor('create task: X', [])).toEqual([]);
  });

  it('answers with tool calls only when the request offers tools', async () => {
    const fake = new FakeAiAdapter();
    const base = {
      model: 'fake-1',
      messages: [{ role: 'user' as const, content: 'create task: X' }],
    };
    const plain = await fake.generate(base, { signal });
    expect(plain.toolCalls).toEqual([]);
    const withTools = await fake.generate(
      { ...base, tools: [{ name: 'create_task', description: 'd', parameters: {} }] },
      { signal },
    );
    expect(withTools.finishReason).toBe('tool_calls');
    expect(withTools.toolCalls).toHaveLength(1);
    expect(withTools.text).toBe('I prepared 1 step(s) for you to review.');
  });
});
