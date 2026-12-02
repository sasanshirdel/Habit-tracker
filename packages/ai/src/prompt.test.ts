import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { sampleFromJsonSchema } from './adapters/fake.js';
import { AiPromptError, PROMPT_KEY_PATTERN, renderPrompt, templateVariables } from './prompt.js';
import { jsonSchemaOf } from './tools.js';

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AiPromptError);
    return [(error as AiPromptError).code, (error as AiPromptError).names];
  }
  throw new Error('expected an AiPromptError');
};

describe('prompt templates', () => {
  it('renders placeholders literally, in one pass', () => {
    expect(
      renderPrompt('Hi {{name}}, {{ days }} days. {{name}}!', { name: '{{days}}', days: 30 }),
    ).toBe('Hi {{days}}, 30 days. {{days}}!');
  });

  it('lists variables in first-use order', () => {
    expect(templateVariables('{{b}} {{a}} {{b}}')).toEqual(['b', 'a']);
    expect(templateVariables('no variables')).toEqual([]);
  });

  it('a missing or an unknown variable fails with its name, never its value', () => {
    expect(code(() => renderPrompt('{{a}} {{b}}', { a: 'secret value' }))).toEqual([
      'PROMPT_VARIABLE_MISSING',
      ['b'],
    ]);
    expect(code(() => renderPrompt('{{a}}', { a: 1, typo: 'secret value' }))).toEqual([
      'PROMPT_VARIABLE_UNKNOWN',
      ['typo'],
    ]);
  });

  it('does not evaluate anything', () => {
    expect(code(() => renderPrompt('{{ a.b }}', {}))[0]).toBe('PROMPT_TEMPLATE_INVALID');
    expect(code(() => renderPrompt('{{constructor}} {{', {}))[0]).toBe('PROMPT_TEMPLATE_INVALID');
    expect(renderPrompt('{{constructor}}', { constructor: 'x' })).toBe('x');
    expect(code(() => renderPrompt('{{toString}}', {}))[0]).toBe('PROMPT_VARIABLE_MISSING');
  });

  it('rejects oversized templates', () => {
    expect(code(() => templateVariables('x'.repeat(20_001)))[0]).toBe('PROMPT_TEMPLATE_INVALID');
  });

  it('prompt keys', () => {
    for (const ok of ['coach.chat', 'goal-breakdown', 'review_summary2', 'a'])
      expect(PROMPT_KEY_PATTERN.test(ok)).toBe(true);
    for (const bad of ['Coach', '1x', 'a..b', 'a.', '', 'a b'])
      expect(PROMPT_KEY_PATTERN.test(bad)).toBe(false);
  });
});

describe('fake structured samples', () => {
  it('satisfy common Zod schemas', () => {
    const schema = z.strictObject({
      id: z.uuid(),
      on: z.iso.date(),
      at: z.iso.datetime(),
      kind: z.enum(['a', 'b']),
      label: z.string().min(10),
      count: z.number().int().min(3),
      ratio: z.number().max(-1),
      flag: z.boolean(),
      maybe: z.string().nullable(),
      tags: z.array(z.string()).min(2),
      nested: z.object({ ok: z.literal(true) }),
    });
    expect(schema.safeParse(sampleFromJsonSchema(jsonSchemaOf(schema))).success).toBe(true);
  });
});
