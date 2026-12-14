import { describe, expect, it } from 'vitest';
import {
  SUPPORT_LIMITS,
  supportMessageSchema,
  supportReplySchema,
  supportSubjectSchema,
  supportTicketCreateSchema,
} from './support.js';

// Support tickets (P10-11 part 1, ADR-0098): plain-text subject and message rules.
describe('support ticket input rules', () => {
  const key = '0195f3a0-0000-7000-8000-000000000001';

  it('accepts a ticket and normalises its text', () => {
    const out = supportTicketCreateSchema.parse({
      category: 'bug',
      subject: '  Streak   reset ',
      message: 'It reset.\r\n\r\n\r\nYesterday  ',
      requestKey: key,
    });
    expect(out).toEqual({
      category: 'bug',
      subject: 'Streak reset',
      message: 'It reset.\n\nYesterday',
      requestKey: key,
    });
  });

  it('keeps Persian text with ZWNJ', () => {
    expect(supportSubjectSchema.parse('زنجیره‌ام صفر شد')).toBe('زنجیره‌ام صفر شد');
  });

  it('refuses markup, control and bidi override characters', () => {
    for (const bad of ['<script>x</script>', 'a <img src=x>', 'a\u0007b', 'a\u202Eb', '<!-- x -->'])
      expect(supportMessageSchema.safeParse(bad).success).toBe(false);
    expect(supportMessageSchema.parse('3 < 5 and < 2 hours')).toBe('3 < 5 and < 2 hours');
  });

  it('enforces lengths, one-line subjects, known categories and a UUID key', () => {
    expect(
      supportSubjectSchema.safeParse('x'.repeat(SUPPORT_LIMITS.subjectMaxLength + 1)).success,
    ).toBe(false);
    expect(supportSubjectSchema.safeParse('two\nlines').success).toBe(false);
    expect(supportSubjectSchema.safeParse('   ').success).toBe(false);
    expect(
      supportMessageSchema.safeParse('x'.repeat(SUPPORT_LIMITS.messageMaxLength + 1)).success,
    ).toBe(false);
    expect(
      supportMessageSchema.safeParse('x'.repeat(SUPPORT_LIMITS.messageMaxLength)).success,
    ).toBe(true);
    const base = { category: 'other', subject: 's', message: 'm', requestKey: key };
    expect(supportTicketCreateSchema.safeParse({ ...base, category: 'legal' }).success).toBe(false);
    expect(supportTicketCreateSchema.safeParse({ ...base, requestKey: 'x' }).success).toBe(false);
    expect(supportTicketCreateSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(supportReplySchema.safeParse({ message: 'ok', requestKey: key }).success).toBe(true);
  });
});
