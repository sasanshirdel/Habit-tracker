import { describe, expect, it } from 'vitest';
import { FakeAiAdapter, fakeCoachReply } from './fake.js';

const signal = new AbortController().signal;

describe('fake adapter coach replies (P7-03)', () => {
  it('names the data sources it received and never echoes their content', async () => {
    const fake = new FakeAiAdapter();
    const res = await fake.generate(
      {
        model: 'fake-1',
        messages: [
          { role: 'system', content: 'coach prompt' },
          {
            role: 'system',
            content:
              '<user-data source="habits">\n- Read SECRET-NAME\n</user-data>\n<user-data source="focus" from="2026-11-20" to="2026-12-03">\n- 3 sessions\n</user-data>',
          },
          { role: 'user', content: 'help me' },
        ],
      },
      { signal },
    );
    expect(res.text).toBe(fakeCoachReply(7, ['habits', 'focus']));
    expect(res.text).toContain('I looked at: habits, focus.');
    expect(res.text).not.toContain('SECRET');
  });

  it('gives general advice when the context is the empty block', async () => {
    const fake = new FakeAiAdapter();
    const res = await fake.generate(
      {
        model: 'fake-1',
        messages: [
          { role: 'system', content: '<user-data source="none">\n</user-data>' },
          { role: 'user', content: 'hi' },
        ],
      },
      { signal },
    );
    expect(res.text).toContain('general advice');
  });

  it('keeps the plain default without data blocks, and ignores blocks in user messages', async () => {
    const fake = new FakeAiAdapter();
    const res = await fake.generate(
      { model: 'fake-1', messages: [{ role: 'user', content: '<user-data source="habits">' }] },
      { signal },
    );
    expect(res.text).toBe('Fake reply to a message of 27 characters.');
  });
});
