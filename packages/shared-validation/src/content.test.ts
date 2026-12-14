import { describe, expect, it } from 'vitest';
import {
  contentBodySchema,
  contentDraftSchema,
  contentSlugSchema,
  contentTextProblems,
  contentTitleSchema,
  helpContentQuerySchema,
  normalizeContentBody,
  parseContentBlocks,
  parseContentInline,
} from './content.js';

// Admin-editable help content (P10-10 part 1, ADR-0097): the strict text format and its rules.
describe('content text rules', () => {
  const draft = {
    titleEn: 'How do streaks work?',
    titleFa: 'زنجیره‌ها چطور کار می‌کنند؟',
    bodyEn: 'A streak counts days.\n\n- Grace days\n- **Skipped** days',
    bodyFa: 'زنجیره روزها را می‌شمارد.',
    sortOrder: 10,
  };

  it('normalises bodies: CRLF, trailing spaces, blank-line runs, NFC', () => {
    expect(normalizeContentBody('  a  \r\nb\r\r\n\n\n\nc  ')).toBe('a\nb\n\nc');
    expect(normalizeContentBody('e\u0301')).toBe('\u00e9');
    expect(contentBodySchema.parse('x\r\n\r\n\r\ny')).toBe('x\n\ny');
  });

  it('titles are one trimmed line; Persian ZWNJ is kept', () => {
    expect(contentTitleSchema.parse('  Hello   world ')).toBe('Hello world');
    expect(contentTitleSchema.parse('زنجیره‌ها')).toBe('زنجیره‌ها');
    expect(contentTitleSchema.safeParse('two\nlines').success).toBe(false);
    expect(contentTitleSchema.safeParse('   ').success).toBe(false);
    expect(contentTitleSchema.safeParse('x'.repeat(161)).success).toBe(false);
  });

  it('refuses HTML-like markup, controls and bidi overrides (XSS / spoofing)', () => {
    for (const bad of [
      '<script>alert(1)</script>',
      'hi <img src=x onerror=alert(1)>',
      'a </p> b',
      '<!-- comment -->',
      '<!DOCTYPE html>',
      '<?xml version="1.0"?>',
      '< svg onload=alert(1)>',
    ]) {
      expect(contentBodySchema.safeParse(bad).success, bad).toBe(false);
      expect(contentTitleSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(contentTextProblems('a\u0007b', true)).toEqual(['control_character']);
    expect(contentTextProblems('a\u202Eb', true)).toEqual(['bidi_control']);
    expect(contentTextProblems('a\nb', false)).toEqual(['line_break_not_allowed']);
    // Plain comparisons stay allowed.
    expect(contentBodySchema.parse('Under < 2 hours, 3 < 5 and 5 > 3')).toBe(
      'Under < 2 hours, 3 < 5 and 5 > 3',
    );
  });

  it('a draft needs both languages, a sort order, and nothing else', () => {
    expect(contentDraftSchema.parse(draft)).toEqual(draft);
    expect(contentDraftSchema.safeParse({ ...draft, titleFa: '' }).success).toBe(false);
    const { bodyFa: _bodyFa, ...noFa } = draft;
    expect(contentDraftSchema.safeParse(noFa).success).toBe(false);
    expect(contentDraftSchema.safeParse({ ...draft, html: '<b>' }).success).toBe(false);
    expect(contentDraftSchema.safeParse({ ...draft, sortOrder: -1 }).success).toBe(false);
    expect(contentDraftSchema.safeParse({ ...draft, bodyEn: 'x'.repeat(5001) }).success).toBe(
      false,
    );
  });

  it('slugs are lower-case hyphenated words; locale defaults to en', () => {
    expect(contentSlugSchema.safeParse('export-my-data').success).toBe(true);
    for (const bad of ['Export', 'a--b', '-a', 'a_b', 'a b', 'x'.repeat(65)]) {
      expect(contentSlugSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(helpContentQuerySchema.parse({})).toEqual({ locale: 'en' });
    expect(helpContentQuerySchema.safeParse({ locale: 'de' }).success).toBe(false);
  });
});

describe('content rendering model', () => {
  it('splits bold runs; an unmatched marker stays text', () => {
    expect(parseContentInline('a **b** c')).toEqual([
      { text: 'a ', strong: false },
      { text: 'b', strong: true },
      { text: ' c', strong: false },
    ]);
    expect(parseContentInline('2 ** 3')).toEqual([{ text: '2 ** 3', strong: false }]);
    expect(parseContentInline('**x** and ** y')).toEqual([
      { text: 'x', strong: true },
      { text: ' and ** y', strong: false },
    ]);
  });

  it('builds paragraphs and lists; markup-like text is only ever text', () => {
    expect(parseContentBlocks('Intro\nline two\n\n- one\n- **two**\nAfter')).toEqual([
      {
        type: 'paragraph',
        lines: [[{ text: 'Intro', strong: false }], [{ text: 'line two', strong: false }]],
      },
      {
        type: 'list',
        items: [[{ text: 'one', strong: false }], [{ text: 'two', strong: true }]],
      },
      { type: 'paragraph', lines: [[{ text: 'After', strong: false }]] },
    ]);
    expect(parseContentBlocks('<b>x</b>')).toEqual([
      { type: 'paragraph', lines: [[{ text: '<b>x</b>', strong: false }]] },
    ]);
    expect(parseContentBlocks('')).toEqual([]);
  });
});
